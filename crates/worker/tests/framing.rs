//! 枠の符号化（`Content-Length` 区切り）の試験。T006（先に書く）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::io::{self, BufReader, Cursor, Read};

use unnotator_worker::framing::{FrameError, parse_body, read_frame, write_frame};
use unnotator_worker::limits::{MAX_FRAME_BYTES, MAX_HEADER_BYTES};

fn frame(body: &[u8]) -> Vec<u8> {
    let mut bytes = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
    bytes.extend_from_slice(body);
    bytes
}

fn reader(bytes: Vec<u8>) -> BufReader<Cursor<Vec<u8>>> {
    BufReader::new(Cursor::new(bytes))
}

/// 1 バイトずつしか返さない読み手（分割して届く場合）。
struct OneByte(Cursor<Vec<u8>>);

impl Read for OneByte {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if buf.is_empty() {
            return Ok(0);
        }
        self.0.read(&mut buf[..1])
    }
}

#[test]
fn reads_one_frame() {
    let mut r = reader(frame(br#"{"jsonrpc":"2.0"}"#));
    assert_eq!(read_frame(&mut r).unwrap().unwrap(), br#"{"jsonrpc":"2.0"}"#);
    assert!(read_frame(&mut r).unwrap().is_none(), "きれいな EOF は None");
}

#[test]
fn reads_frame_delivered_one_byte_at_a_time() {
    let mut r = BufReader::with_capacity(1, OneByte(Cursor::new(frame(b"{\"a\":1}"))));
    assert_eq!(read_frame(&mut r).unwrap().unwrap(), b"{\"a\":1}");
}

#[test]
fn reads_several_frames_arriving_together() {
    let mut bytes = frame(b"{\"n\":1}");
    bytes.extend(frame(b"{\"n\":2}"));
    bytes.extend(frame(b"{\"n\":3}"));
    let mut r = reader(bytes);
    for expected in [b"{\"n\":1}", b"{\"n\":2}", b"{\"n\":3}"] {
        assert_eq!(read_frame(&mut r).unwrap().unwrap(), expected);
    }
    assert!(read_frame(&mut r).unwrap().is_none());
}

#[test]
fn ignores_other_headers_and_header_case() {
    let body = b"{}";
    let mut bytes = b"content-type: application/vscode-jsonrpc; charset=utf-8\r\nCONTENT-LENGTH: 2\r\n\r\n".to_vec();
    bytes.extend_from_slice(body);
    assert_eq!(read_frame(&mut reader(bytes)).unwrap().unwrap(), body);
}

#[test]
fn empty_body_is_a_frame() {
    assert_eq!(read_frame(&mut reader(frame(b""))).unwrap().unwrap(), b"");
}

#[test]
fn missing_content_length_is_an_error() {
    let bytes = b"Content-Type: x\r\n\r\n{}".to_vec();
    assert!(matches!(
        read_frame(&mut reader(bytes)),
        Err(FrameError::MissingLength)
    ));
}

#[test]
fn non_numeric_or_negative_length_is_an_error() {
    for value in ["abc", "-5", "1e3", "", "0x10", "12 34"] {
        let bytes = format!("Content-Length: {value}\r\n\r\n{{}}").into_bytes();
        assert!(
            matches!(read_frame(&mut reader(bytes)), Err(FrameError::BadLength)),
            "値 {value:?} は拒否される"
        );
    }
}

#[test]
fn line_that_is_not_a_header_is_an_error() {
    // 枠の外の文字（print() の出力など）が標準出力に混ざった場合
    let bytes = b"this is not a frame\n".to_vec();
    assert!(matches!(
        read_frame(&mut reader(bytes)),
        Err(FrameError::BadHeader)
    ));
}

#[test]
fn header_section_over_the_limit_is_an_error() {
    let long = "X".repeat(MAX_HEADER_BYTES + 10);
    let bytes = format!("X-Long: {long}\r\nContent-Length: 2\r\n\r\n{{}}").into_bytes();
    assert!(matches!(
        read_frame(&mut reader(bytes)),
        Err(FrameError::HeaderTooLong)
    ));
}

#[test]
fn many_small_headers_over_the_limit_are_an_error() {
    let mut text = String::new();
    while text.len() <= MAX_HEADER_BYTES {
        text.push_str("X-A: b\r\n");
    }
    text.push_str("Content-Length: 2\r\n\r\n{}");
    assert!(matches!(
        read_frame(&mut reader(text.into_bytes())),
        Err(FrameError::HeaderTooLong)
    ));
}

#[test]
fn frame_over_the_limit_is_refused_before_reading_the_body() {
    let len = MAX_FRAME_BYTES + 1;
    // 本文は付けない。長さだけで拒否できなければ、読み切れず Truncated になってしまう
    let bytes = format!("Content-Length: {len}\r\n\r\n").into_bytes();
    assert!(matches!(
        read_frame(&mut reader(bytes)),
        Err(FrameError::FrameTooLarge { len: l }) if l == len
    ));
}

#[test]
fn frame_exactly_at_the_limit_is_accepted_by_the_length_check() {
    // 上限ちょうどの長さは、長さの検査を通る（本文が無いので、途中切れになる）
    let bytes = format!("Content-Length: {MAX_FRAME_BYTES}\r\n\r\nabc").into_bytes();
    assert!(matches!(
        read_frame(&mut reader(bytes)),
        Err(FrameError::Truncated)
    ));
}

#[test]
fn truncated_body_is_an_error() {
    let bytes = b"Content-Length: 10\r\n\r\n{\"a\":".to_vec();
    assert!(matches!(
        read_frame(&mut reader(bytes)),
        Err(FrameError::Truncated)
    ));
}

#[test]
fn eof_in_the_middle_of_the_header_is_an_error() {
    let bytes = b"Content-Len".to_vec();
    assert!(matches!(
        read_frame(&mut reader(bytes)),
        Err(FrameError::Truncated)
    ));
}

#[test]
fn parse_body_accepts_json_and_rejects_bad_utf8_and_bad_json() {
    assert_eq!(
        parse_body("{\"a\":\"日本語\"}".as_bytes()).unwrap()["a"],
        "日本語"
    );
    assert!(matches!(
        parse_body(&[0xff, 0xfe, b'{', b'}']),
        Err(FrameError::BadUtf8)
    ));
    assert!(matches!(parse_body(b"{nope"), Err(FrameError::BadJson)));
}

#[test]
fn write_uses_the_byte_length_not_the_char_count() {
    let body = "{\"s\":\"こんにちは\"}".as_bytes();
    let mut out = Vec::new();
    write_frame(&mut out, body).unwrap();
    let text = String::from_utf8(out.clone()).unwrap();
    assert!(text.starts_with(&format!("Content-Length: {}\r\n\r\n", body.len())));
    assert!(body.len() > "{\"s\":\"こんにちは\"}".chars().count());
    // 書いたものを読み戻せる
    assert_eq!(read_frame(&mut reader(out)).unwrap().unwrap(), body);
}

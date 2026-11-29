//! 枠の符号化。LSP と同じ `Content-Length: <バイト数>\r\n\r\n<本文>`（契約: `protocol.ts` の冒頭）。
//!
//! 読み手は、信頼しない入力として扱う: ヘッダーの長さ・本文の長さに上限を置き、
//! 上限を超える・壊れている入力は、本文を読まずに（または読み切れずに）エラーにする。
//! エラーが出たら、そのワーカーは異常終了として扱う（`contracts/protocol-behavior.md` の 1）。

use std::io::{self, BufRead, Read, Write};

use serde_json::Value;
use thiserror::Error;

use crate::limits::{MAX_FRAME_BYTES, MAX_HEADER_BYTES};

#[derive(Debug, Error)]
pub enum FrameError {
    #[error("入出力に失敗しました: {0}")]
    Io(#[from] io::Error),
    #[error("Content-Length がありません")]
    MissingLength,
    #[error("Content-Length が数ではありません")]
    BadLength,
    #[error("ヘッダーの形が正しくありません")]
    BadHeader,
    #[error("ヘッダー部が上限を超えました")]
    HeaderTooLong,
    #[error("枠が上限を超えました: {len} バイト")]
    FrameTooLarge { len: usize },
    #[error("枠の途中で入力が終わりました")]
    Truncated,
    #[error("本文が UTF-8 ではありません")]
    BadUtf8,
    #[error("本文が JSON ではありません")]
    BadJson,
}

/// 1 つの枠の本文を読む。きれいな EOF（次の枠が始まる前）は `Ok(None)`。
pub fn read_frame<R: BufRead>(reader: &mut R) -> Result<Option<Vec<u8>>, FrameError> {
    let mut header_bytes = 0usize;
    let mut length: Option<usize> = None;
    let mut line = Vec::new();
    loop {
        let remaining = MAX_HEADER_BYTES - header_bytes;
        if remaining == 0 {
            return Err(FrameError::HeaderTooLong);
        }
        line.clear();
        let read = reader
            .by_ref()
            .take(remaining as u64)
            .read_until(b'\n', &mut line)?;
        if read == 0 {
            return if header_bytes == 0 {
                Ok(None)
            } else {
                Err(FrameError::Truncated)
            };
        }
        header_bytes += read;
        if line.last() != Some(&b'\n') {
            // 改行が無いまま、上限に達したか、入力が終わった
            return if read == remaining {
                Err(FrameError::HeaderTooLong)
            } else {
                Err(FrameError::Truncated)
            };
        }
        let text = std::str::from_utf8(&line).map_err(|_| FrameError::BadHeader)?;
        let text = text.strip_suffix('\n').unwrap_or(text);
        let text = text.strip_suffix('\r').unwrap_or(text);
        if text.is_empty() {
            break;
        }
        let (name, value) = text.split_once(':').ok_or(FrameError::BadHeader)?;
        if name.trim().eq_ignore_ascii_case("content-length") {
            let value = value.trim();
            if value.is_empty() || !value.bytes().all(|b| b.is_ascii_digit()) {
                return Err(FrameError::BadLength);
            }
            length = Some(value.parse().map_err(|_| FrameError::BadLength)?);
        }
    }
    let length = length.ok_or(FrameError::MissingLength)?;
    if length > MAX_FRAME_BYTES {
        return Err(FrameError::FrameTooLarge { len: length });
    }
    // 長さを信用して先に確保しない（偽の長さで、メモリを使い切らせない）
    let mut body = Vec::new();
    reader
        .by_ref()
        .take(length as u64)
        .read_to_end(&mut body)?;
    if body.len() < length {
        return Err(FrameError::Truncated);
    }
    Ok(Some(body))
}

/// 本文を UTF-8 の JSON として読む。
pub fn parse_body(body: &[u8]) -> Result<Value, FrameError> {
    let text = std::str::from_utf8(body).map_err(|_| FrameError::BadUtf8)?;
    serde_json::from_str(text).map_err(|_| FrameError::BadJson)
}

/// 本文を枠にして書く（長さは UTF-8 のバイト数）。書いたあとに flush する。
pub fn write_frame<W: Write>(writer: &mut W, body: &[u8]) -> io::Result<()> {
    write!(writer, "Content-Length: {}\r\n\r\n", body.len())?;
    writer.write_all(body)?;
    writer.flush()
}

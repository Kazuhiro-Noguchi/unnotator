//! ブロブの検査・登録簿・読み出し・片付けの試験。T048（先に書く）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use unnotator_core::clock::ManualClock;
use unnotator_worker::blob::{BlobError, BlobRegistry};
use unnotator_worker::limits::{BLOB_EXT_TOTAL_BYTES, BLOB_MAX_BYTES, BLOB_UNREAD_TTL};

const EXT: &str = "com.example.det";

fn session(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("unno-blob-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn registry() -> (BlobRegistry, Arc<ManualClock>) {
    let clock = Arc::new(ManualClock::new(1_000_000));
    (BlobRegistry::new(clock.clone()), clock)
}

fn write(dir: &Path, name: &str, bytes: &[u8]) {
    fs::write(dir.join(name), bytes).unwrap();
}

#[test]
fn a_regular_file_directly_in_the_session_dir_is_registered_and_read_once() {
    let dir = session("ok");
    let (blobs, _) = registry();
    write(&dir, "mask.bin", b"\x01\x02\x03");
    let id = blobs.register(EXT, &dir, "mask.bin").unwrap();
    assert!(id.starts_with("blob_") && id.len() > 8);
    assert_eq!(blobs.read(EXT, &id).unwrap(), b"\x01\x02\x03");
    // 読んだら消える（ファイルも、登録も）
    assert!(!dir.join("mask.bin").exists());
    assert!(matches!(blobs.read(EXT, &id), Err(BlobError::NotFound)));
}

#[test]
fn issued_ids_are_unique() {
    let dir = session("unique");
    let (blobs, _) = registry();
    let mut ids = std::collections::HashSet::new();
    for i in 0..50 {
        write(&dir, &format!("f{i}.bin"), b"x");
        assert!(ids.insert(blobs.register(EXT, &dir, &format!("f{i}.bin")).unwrap()));
    }
}

#[test]
fn unsafe_names_are_refused() {
    let dir = session("names");
    let (blobs, _) = registry();
    write(&dir, "ok.bin", b"x");
    fs::create_dir_all(dir.join("sub")).unwrap();
    write(&dir.join("sub"), "inner.bin", b"x");
    write(dir.parent().unwrap(), "outside.bin", b"x");
    for name in ["", ".", "..", "../outside.bin", "sub/inner.bin", "sub\\inner.bin", ".hidden", "a:b", "bad\0name", "/etc/passwd", "C:\\Windows\\x"] {
        assert!(
            matches!(blobs.register(EXT, &dir, name), Err(BlobError::Invalid(_))),
            "{name:?} は拒否される"
        );
    }
    // ディレクトリ・存在しないもの
    assert!(matches!(blobs.register(EXT, &dir, "sub"), Err(BlobError::Invalid(_))));
    assert!(matches!(blobs.register(EXT, &dir, "missing.bin"), Err(BlobError::Invalid(_))));
    assert!(blobs.register(EXT, &dir, "ok.bin").is_ok());
}

#[cfg(unix)]
#[test]
fn symbolic_links_are_refused() {
    let dir = session("symlink");
    let (blobs, _) = registry();
    let secret = dir.parent().unwrap().join(format!("secret-{}.txt", std::process::id()));
    fs::write(&secret, b"secret").unwrap();
    std::os::unix::fs::symlink(&secret, dir.join("link.bin")).unwrap();
    assert!(matches!(blobs.register(EXT, &dir, "link.bin"), Err(BlobError::Invalid(_))));
    let _ = fs::remove_file(&secret);
}

#[test]
fn size_limits_are_enforced_per_blob_and_per_extension() {
    let dir = session("limits");
    let (blobs, _) = registry();
    // 1 件の上限・拡張機能ごとの合計は、実際に巨大なファイルを作らず、疎なファイル（長さだけ）で試す
    let big = fs::File::create(dir.join("big.bin")).unwrap();
    big.set_len(BLOB_MAX_BYTES + 1).unwrap();
    assert!(matches!(blobs.register(EXT, &dir, "big.bin"), Err(BlobError::TooLarge)));
    // 上限ちょうど 4 件で、合計（4 GiB）に達する。5 件目は拒否される。ほかの拡張機能は影響を受けない
    for i in 0..4 {
        let f = fs::File::create(dir.join(format!("m{i}.bin"))).unwrap();
        f.set_len(BLOB_MAX_BYTES).unwrap();
        blobs.register(EXT, &dir, &format!("m{i}.bin")).unwrap();
    }
    assert_eq!(BLOB_EXT_TOTAL_BYTES, BLOB_MAX_BYTES * 4);
    write(&dir, "extra.bin", b"x");
    assert!(matches!(blobs.register(EXT, &dir, "extra.bin"), Err(BlobError::QuotaExceeded)));
    assert!(blobs.register("com.example.other", &dir, "extra.bin").is_ok());
}

#[test]
fn only_the_owner_can_read_and_other_failures_look_the_same() {
    let dir = session("owner");
    let (blobs, _) = registry();
    write(&dir, "a.bin", b"secret");
    let id = blobs.register(EXT, &dir, "a.bin").unwrap();
    // 別の拡張機能・存在しない ID は、区別なく NotFound。しかも、持ち主の分は消えない
    assert!(matches!(blobs.read("com.example.other", &id), Err(BlobError::NotFound)));
    assert!(matches!(blobs.read(EXT, "blob_0000000000000000"), Err(BlobError::NotFound)));
    assert!(matches!(blobs.read(EXT, "../etc/passwd"), Err(BlobError::NotFound)));
    assert_eq!(blobs.read(EXT, &id).unwrap(), b"secret");
}

#[test]
fn unread_blobs_expire_after_the_ttl() {
    let dir = session("ttl");
    let (blobs, clock) = registry();
    write(&dir, "a.bin", b"x");
    write(&dir, "b.bin", b"y");
    let old = blobs.register(EXT, &dir, "a.bin").unwrap();
    clock.advance(i64::try_from(BLOB_UNREAD_TTL.as_millis()).unwrap() - 1000);
    let fresh = blobs.register(EXT, &dir, "b.bin").unwrap(); // 古いものの期限の少し手前
    clock.advance(2000); // a は期限を過ぎ、b はまだ
    assert!(matches!(blobs.read(EXT, &old), Err(BlobError::NotFound)));
    assert!(!dir.join("a.bin").exists(), "期限切れのファイルは消える");
    assert_eq!(blobs.read(EXT, &fresh).unwrap(), b"y");
}

#[test]
fn a_released_dir_stays_until_its_last_unread_blob_is_gone() {
    let dir = session("release");
    let (blobs, _) = registry();
    write(&dir, "a.bin", b"1");
    write(&dir, "b.bin", b"2");
    let a = blobs.register(EXT, &dir, "a.bin").unwrap();
    let b = blobs.register(EXT, &dir, "b.bin").unwrap();
    blobs.release_dir(&dir); // ワーカーの回が終わった
    assert!(dir.exists(), "読まれていないブロブがある間は、置き場を残す");
    assert_eq!(blobs.read(EXT, &a).unwrap(), b"1");
    assert!(dir.exists());
    assert_eq!(blobs.read(EXT, &b).unwrap(), b"2");
    assert!(!dir.exists(), "最後が消えたら、置き場も消える");
}

#[test]
fn releasing_a_dir_without_blobs_removes_it_at_once() {
    let dir = session("release-empty");
    let (blobs, _) = registry();
    write(&dir, "leftover.bin", b"x"); // 登録されなかったファイル
    blobs.release_dir(&dir);
    assert!(!dir.exists());
}

#[test]
fn forgetting_everything_removes_all_files() {
    let dir = session("clear");
    let (blobs, _) = registry();
    write(&dir, "a.bin", b"1");
    let id = blobs.register(EXT, &dir, "a.bin").unwrap();
    blobs.clear();
    assert!(matches!(blobs.read(EXT, &id), Err(BlobError::NotFound)));
    assert!(!dir.join("a.bin").exists());
}

// ---- 範囲を指定して読む（IPC は、1 回に運ぶ大きさを抑えるため、範囲で読む）----

#[test]
fn ranged_reads_deliver_chunks_and_remove_the_blob_with_the_last_one() {
    let dir = session("ranged");
    let (blobs, _) = registry();
    write(&dir, "a.bin", b"0123456789");
    let id = blobs.register(EXT, &dir, "a.bin").unwrap();
    let c1 = blobs.read_range(EXT, &id, 0, 4).unwrap();
    assert_eq!((c1.bytes.as_slice(), c1.done), (&b"0123"[..], false));
    let c2 = blobs.read_range(EXT, &id, 4, 4).unwrap();
    assert_eq!((c2.bytes.as_slice(), c2.done), (&b"4567"[..], false));
    assert!(dir.join("a.bin").exists(), "最後まで読むまでは、残る");
    let c3 = blobs.read_range(EXT, &id, 8, 4).unwrap();
    assert_eq!((c3.bytes.as_slice(), c3.done), (&b"89"[..], true));
    assert!(!dir.join("a.bin").exists());
    assert!(matches!(blobs.read_range(EXT, &id, 0, 4), Err(BlobError::NotFound)));
}

#[test]
fn a_chunk_ending_exactly_at_the_end_is_done() {
    let dir = session("exact");
    let (blobs, _) = registry();
    write(&dir, "a.bin", b"01234567");
    let id = blobs.register(EXT, &dir, "a.bin").unwrap();
    assert!(!blobs.read_range(EXT, &id, 0, 4).unwrap().done);
    let last = blobs.read_range(EXT, &id, 4, 4).unwrap();
    assert!(last.done);
    assert!(matches!(blobs.read_range(EXT, &id, 4, 4), Err(BlobError::NotFound)));
}

#[test]
fn ranged_reads_refuse_other_owners_and_offsets_past_the_end() {
    let dir = session("ranged-bad");
    let (blobs, _) = registry();
    write(&dir, "a.bin", b"0123");
    let id = blobs.register(EXT, &dir, "a.bin").unwrap();
    assert!(matches!(blobs.read_range("com.example.other", &id, 0, 4), Err(BlobError::NotFound)));
    assert!(matches!(blobs.read_range(EXT, &id, 9, 4), Err(BlobError::NotFound)));
    // どちらの失敗でも、持ち主の分は消えない
    assert_eq!(blobs.read_range(EXT, &id, 0, 4).unwrap().bytes, b"0123");
}

#[test]
fn a_partly_read_blob_still_expires() {
    let dir = session("ranged-ttl");
    let (blobs, clock) = registry();
    write(&dir, "a.bin", b"0123456789");
    let id = blobs.register(EXT, &dir, "a.bin").unwrap();
    blobs.read_range(EXT, &id, 0, 4).unwrap();
    clock.advance(i64::try_from(BLOB_UNREAD_TTL.as_millis()).unwrap() + 1);
    assert!(matches!(blobs.read_range(EXT, &id, 4, 4), Err(BlobError::NotFound)));
}

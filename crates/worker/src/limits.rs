//! 大きさ・頻度・時間の上限。値の出典は `specs/010-python-worker/data-model.md` の「上限」の表。
//!
//! マニフェストで変えられるのは `startupTimeoutSec`・`requestTimeoutSec`・`idleTimeoutSec` だけで、
//! ここにあるものは定数（拡張機能は変えられない）。

use std::time::Duration;

/// 1 つの枠の本文の上限。超えたら、そのワーカーを異常終了として扱う。
pub const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
/// ヘッダー部（空行まで）の上限。
pub const MAX_HEADER_BYTES: usize = 1024;
/// ワーカーごとの、同時に重なる要求の上限。
pub const MAX_IN_FLIGHT: usize = 64;
/// `$asset`・`$blob` の走査の深さの上限。
pub const MAX_JSON_DEPTH: usize = 64;
/// 同じく、節の数の上限。
pub const MAX_JSON_NODES: usize = 100_000;
/// `host/*` の頻度（ワーカーごと、1 秒あたり）。
pub const HOST_CALLS_PER_SEC: u32 = 200;
/// `host/*` の応答の大きさ。
pub const HOST_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
/// ブロブ 1 件の大きさ。
pub const BLOB_MAX_BYTES: u64 = 1024 * 1024 * 1024;
/// 拡張機能ごとの、ブロブの合計。
pub const BLOB_EXT_TOTAL_BYTES: u64 = 4 * 1024 * 1024 * 1024;
/// 読まれないブロブが消えるまで（要求の完了から）。
pub const BLOB_UNREAD_TTL: Duration = Duration::from_secs(10 * 60);
/// キャンセル・時間切れのあとの猶予。応答が無ければ強制終了する。
pub const CANCEL_GRACE: Duration = Duration::from_secs(5);
/// `exit` のあとの猶予。終わらなければ強制終了する。
pub const SHUTDOWN_GRACE: Duration = Duration::from_secs(3);
/// 異常終了を数える窓。
pub const CRASH_WINDOW: Duration = Duration::from_secs(60);
/// 窓の中で再起動してよい回数（これを超える異常終了で `Disabled`）。
pub const CRASH_MAX: usize = 3;
/// 1・2・3 回目の再起動の前の待ち。
pub const RESTART_BACKOFF: [Duration; 3] = [
    Duration::ZERO,
    Duration::from_secs(1),
    Duration::from_secs(2),
];
/// 環境の構築の失敗の理由に残す出力の末尾。
pub const ENV_TAIL_BYTES: usize = 4 * 1024;
/// ログの 1 行。
pub const LOG_LINE_BYTES: usize = 8 * 1024;
/// ログ 1 ファイルの大きさ（超えたら回転する）。
pub const LOG_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// 回転で残す世代の数。
pub const LOG_KEEP: usize = 2;

#[cfg(test)]
mod tests {
    use super::*;

    /// data-model.md の「上限」の表と食い違わないこと（値を変えるときは、表も直す）。
    #[test]
    fn values_match_the_data_model_table() {
        assert_eq!(MAX_FRAME_BYTES, 67_108_864);
        assert_eq!(MAX_HEADER_BYTES, 1024);
        assert_eq!(MAX_IN_FLIGHT, 64);
        assert_eq!(MAX_JSON_DEPTH, 64);
        assert_eq!(MAX_JSON_NODES, 100_000);
        assert_eq!(HOST_CALLS_PER_SEC, 200);
        assert_eq!(HOST_RESPONSE_BYTES, 8_388_608);
        assert_eq!(BLOB_MAX_BYTES, 1_073_741_824);
        assert_eq!(BLOB_EXT_TOTAL_BYTES, 4_294_967_296);
        assert_eq!(BLOB_UNREAD_TTL, Duration::from_secs(600));
        assert_eq!(CANCEL_GRACE, Duration::from_secs(5));
        assert_eq!(SHUTDOWN_GRACE, Duration::from_secs(3));
        assert_eq!(CRASH_WINDOW, Duration::from_secs(60));
        assert_eq!(CRASH_MAX, 3);
        assert_eq!(
            RESTART_BACKOFF,
            [Duration::ZERO, Duration::from_secs(1), Duration::from_secs(2)]
        );
        assert_eq!(ENV_TAIL_BYTES, 4096);
        assert_eq!(LOG_LINE_BYTES, 8192);
        assert_eq!(LOG_FILE_BYTES, 5_242_880);
        assert_eq!(LOG_KEEP, 2);
    }
}

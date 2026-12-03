//! IPC コマンド（contracts/ipc.md）。媒体に関係しない見本だけを置く。

use std::io::Write;

use serde::{Deserialize, Serialize};
use specta::Type;

/// 計測モードを有効にする環境変数。
pub const MEASURE_STARTUP_ENV: &str = "UNNOTATOR_MEASURE_STARTUP";

/// アプリ名と版数（型付きの通路が往復することを示す見本）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AppInfo {
    pub name: String,
    pub version: String,
}

/// アプリ名と版数を返す。失敗しない。
#[tauri::command]
#[specta::specta]
pub fn app_info() -> AppInfo {
    AppInfo {
        name: "unnotator".to_owned(),
        version: env!("CARGO_PKG_VERSION").to_owned(),
    }
}

/// 最初の描画の知らせを、すでに受けたか（2 回目以降は、画面の読み込み直し）。
static READY_SEEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 画面が、最初の描画を知らせたか。
pub fn frontend_ready() -> bool {
    READY_SEEN.load(std::sync::atomic::Ordering::SeqCst)
}

/// 画面の起動が、この時間のうちに知らせてこなければ、ログに警告を出す。
pub const FRONTEND_READY_WATCHDOG: std::time::Duration = std::time::Duration::from_secs(30);

/// 画面が起動しないとき（モジュールの読み込みの失敗など）に、ログへ警告を出す見張りを始める。
pub fn watch_frontend_ready() {
    std::thread::spawn(|| {
        std::thread::sleep(FRONTEND_READY_WATCHDOG);
        if !frontend_ready() {
            tracing::warn!(
                "the frontend has not reported ready within {} s; it may have failed to load (check the frontend errors above, or open the developer tools)",
                FRONTEND_READY_WATCHDOG.as_secs()
            );
        }
    });
}

/// 画面の起動エラーの 1 件の、記録できる形（制御文字を除き、長さを切る）。
pub fn sanitize_frontend_error(kind: &str, message: &str) -> (String, String) {
    let kind: String = kind
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
        .take(32)
        .collect();
    let message: String = message
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(1000)
        .collect();
    (kind, message)
}

/// 画面の起動エラー（モジュールの読み込みの失敗・捕まえていない例外）を、アプリのログへ出す。
/// モジュールの外の通常のスクリプト（`src/public/boot-error.js`）から呼ばれる。ログは「出力」と、`UNNOTATOR_LOG` の端末に出る。
#[tauri::command]
#[specta::specta]
pub fn report_frontend_error(kind: String, message: String) {
    let (kind, message) = sanitize_frontend_error(&kind, &message);
    tracing::error!(kind = %kind, "frontend: {message}");
}

/// 起動時間の計測モードか。`UNNOTATOR_MEASURE_STARTUP=1` のときだけ true。
pub fn is_measure_startup(value: Option<&str>) -> bool {
    value == Some("1")
}

/// 計測用に標準出力へ書く行。
pub fn ready_line(elapsed_ms: u128) -> String {
    format!("UNNOTATOR_READY_MS={elapsed_ms}")
}

/// シェルの最初の描画が終わったことを知らせる。計測モードなら経過時間を出して正常終了する。
/// 計測用の出力が書けなくてもアプリは止めない。
#[tauri::command]
#[specta::specta]
pub fn report_ready(app: tauri::AppHandle) {
    let elapsed_ms = crate::process_start().elapsed().as_millis();
    let reloaded = READY_SEEN.swap(true, std::sync::atomic::Ordering::SeqCst);
    if is_measure_startup(std::env::var(MEASURE_STARTUP_ENV).ok().as_deref()) {
        let mut stdout = std::io::stdout();
        if let Err(error) =
            writeln!(stdout, "{}", ready_line(elapsed_ms)).and_then(|()| stdout.flush())
        {
            tracing::warn!(%error, "計測用の出力を書けなかった");
        }
        app.exit(0);
    } else {
        // 画面を読み込み直したとき（2 回目以降）は、アプリ本体のログを、そこから新しくする。
        if reloaded {
            crate::app_log::buffer().clear(crate::app_log::APP_LOG_ID);
        }
        // 利用者向けのログではないので、debug。開発の補助（scripts/dev/ui.mjs）は、UNNOTATOR_LOG=debug で、この行を待つ。
        tracing::debug!("Frontend ready: first render finished in {elapsed_ms} ms");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn app_info_returns_name_and_package_version() {
        let info = app_info();
        assert_eq!(info.name, "unnotator");
        assert_eq!(info.version, env!("CARGO_PKG_VERSION"));
    }

    #[test]
    fn ready_line_has_the_documented_format() {
        assert_eq!(ready_line(1234), "UNNOTATOR_READY_MS=1234");
    }

    #[test]
    fn measure_startup_is_enabled_only_by_one() {
        assert!(is_measure_startup(Some("1")));
        assert!(!is_measure_startup(Some("0")));
        assert!(!is_measure_startup(Some("")));
        assert!(!is_measure_startup(None));
    }

    #[test]
    fn frontend_error_is_sanitized_and_cut() {
        let (kind, message) = sanitize_frontend_error("unhandled rejection!", "a\nb\u{7}c\td");
        assert_eq!(kind, "unhandledrejection");
        assert_eq!(message, "a b c d");
        let (_, long) = sanitize_frontend_error("error", &"あ".repeat(5000));
        assert_eq!(long.chars().count(), 1000);
        let (kind, _) = sanitize_frontend_error(&"x".repeat(100), "m");
        assert_eq!(kind.len(), 32);
    }
}

//! アプリ本体のログ（`tracing`）を、「出力」に流す（011）。
//!
//! `tracing` のイベントを、メモリのリングバッファ（拡張機能の出力と同じ作り）に積み、`ExtensionOutputEvent`（`ext_id` は
//! [`APP_LOG_ID`]）で画面に知らせる。拡張機能の ID は `@` で始まらないので、拡張機能の出力とは混ざらない。
//! 積むのは、このアプリのクレート（`unnotator_*`）のデバッグ以上と、それ以外の警告以上（依存先のデバッグは、洪水になるので積まない）。
//! レベルの絞り込みは、画面の設定 `ui.logLevel` が行う。

use std::cell::Cell;
use std::fmt::Write as _;
use std::sync::{LazyLock, OnceLock};

use tauri::AppHandle;
use tauri_specta::Event as _;
use tracing::field::{Field, Visit};
use tracing::{Event, Level, Subscriber};
use tracing_subscriber::Layer;
use tracing_subscriber::layer::Context;
use unnotator_extensions::output::{Coalescer, Gate, OutputBuffer, SOURCE_APP, now_ms};

use crate::extension_commands::ExtensionOutputEvent;

/// 出力の「拡張機能 ID」として使う名前（拡張機能の ID は `@` で始まれない）。
pub const APP_LOG_ID: &str = "@app";

static BUFFER: LazyLock<OutputBuffer> = LazyLock::new(OutputBuffer::new);
static GATE: LazyLock<Coalescer> = LazyLock::new(Coalescer::new);
static HANDLE: OnceLock<AppHandle> = OnceLock::new();

thread_local! {
    /// ログを積む処理の中で、さらにログが出ても、積み直さない（無限に続けない）。
    static BUSY: Cell<bool> = const { Cell::new(false) };
}

/// アプリ本体のログの出力。
pub fn buffer() -> &'static OutputBuffer {
    &BUFFER
}

/// 画面へ知らせるために、`AppHandle` を渡す（起動の `setup` で 1 回）。
pub fn set_app_handle(app: &AppHandle) {
    let _ = HANDLE.set(app.clone());
}

/// このクレートのものとみなす `tracing` の対象（モジュール）の接頭辞。
const OWN_TARGETS: &[&str] = &[
    "unnotator_lib",
    "unnotator_core",
    "unnotator_extensions",
    "unnotator_worker",
    "unnotator",
];

/// 積んでよいか。自分のクレートはデバッグ以上、ほかは警告以上。
pub fn wanted(target: &str, level: &Level) -> bool {
    let own = OWN_TARGETS
        .iter()
        .any(|t| target == *t || target.starts_with(&format!("{t}::")));
    if own {
        *level <= Level::DEBUG
    } else {
        *level <= Level::WARN
    }
}

fn level_name(level: &Level) -> &'static str {
    match *level {
        Level::ERROR => "error",
        Level::WARN => "warn",
        Level::INFO => "info",
        // TRACE も、デバッグとして扱う
        _ => "debug",
    }
}

#[derive(Default)]
struct MessageVisitor {
    message: String,
    fields: String,
}

impl Visit for MessageVisitor {
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        if field.name() == "message" {
            let _ = write!(self.message, "{value:?}");
        } else {
            let _ = write!(self.fields, " {}={value:?}", field.name());
        }
    }

    fn record_str(&mut self, field: &Field, value: &str) {
        if field.name() == "message" {
            self.message.push_str(value);
        } else {
            let _ = write!(self.fields, " {}={value}", field.name());
        }
    }
}

/// 1 行にする（`<モジュール> メッセージ 項目=値`）。
pub fn format_line(target: &str, message: &str, fields: &str) -> String {
    let mut line = String::new();
    let _ = write!(line, "[{target}] {message}{fields}");
    line
}

/// 行を積み、画面に知らせる（100 ms にまとめる）。
fn record(level: &str, line: &str) {
    let at = now_ms();
    BUFFER.push_from(APP_LOG_ID, at, SOURCE_APP, level, line);
    let Some(app) = HANDLE.get() else { return };
    match GATE.gate(APP_LOG_ID, at) {
        Gate::Now => emit(app),
        Gate::Trailing { after_ms } => {
            let app = app.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(after_ms));
                if GATE.flush(APP_LOG_ID, now_ms()) {
                    emit(&app);
                }
            });
        }
        Gate::Skip => {}
    }
}

fn emit(app: &AppHandle) {
    // 送れなかったことを `tracing` に出すと、この層に戻ってくる。`BUSY` が、それを止める。
    let _ = ExtensionOutputEvent {
        ext_id: APP_LOG_ID.to_owned(),
    }
    .emit(app);
}

/// `tracing` のイベントを、出力のバッファに積む層。
pub struct AppLogLayer;

impl<S: Subscriber> Layer<S> for AppLogLayer {
    fn on_event(&self, event: &Event<'_>, _ctx: Context<'_, S>) {
        let meta = event.metadata();
        if !wanted(meta.target(), meta.level()) {
            return;
        }
        if BUSY.with(Cell::get) {
            return;
        }
        BUSY.with(|b| b.set(true));
        let mut visitor = MessageVisitor::default();
        event.record(&mut visitor);
        record(
            level_name(meta.level()),
            &format_line(meta.target(), &visitor.message, &visitor.fields),
        );
        BUSY.with(|b| b.set(false));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_crates_are_wanted_from_debug_and_others_from_warn() {
        assert!(wanted("unnotator_lib::commands", &Level::DEBUG));
        assert!(wanted("unnotator_extensions", &Level::DEBUG));
        assert!(!wanted("unnotator_lib::commands", &Level::TRACE));
        assert!(wanted("hyper::proto", &Level::WARN));
        assert!(!wanted("hyper::proto", &Level::INFO));
        assert!(!wanted("unnotator_other::x", &Level::DEBUG), "接頭辞が違う");
    }

    #[test]
    fn the_app_log_id_can_never_be_an_extension_id() {
        assert!(unnotator_extensions::paths::check_id(APP_LOG_ID).is_err());
    }

    #[test]
    fn levels_map_to_the_four_output_levels() {
        assert_eq!(level_name(&Level::ERROR), "error");
        assert_eq!(level_name(&Level::WARN), "warn");
        assert_eq!(level_name(&Level::INFO), "info");
        assert_eq!(level_name(&Level::DEBUG), "debug");
        assert_eq!(level_name(&Level::TRACE), "debug");
    }

    #[test]
    fn a_line_has_the_module_the_message_and_the_fields() {
        assert_eq!(
            format_line("unnotator_lib::x", "opened", " id=\"a\""),
            "[unnotator_lib::x] opened id=\"a\""
        );
    }

    #[test]
    fn the_layer_pushes_events_into_the_buffer_with_the_app_source() {
        use tracing_subscriber::prelude::*;
        let subscriber = tracing_subscriber::registry().with(AppLogLayer);
        tracing::subscriber::with_default(subscriber, || {
            tracing::info!(target: "unnotator_lib::selftest_a", count = 3, "hello app");
            tracing::debug!(target: "hyper::noisy", "dropped");
        });
        let lines = buffer().tail(APP_LOG_ID, usize::MAX);
        let mine: Vec<_> = lines
            .iter()
            .filter(|l| l.text.contains("selftest_a"))
            .collect();
        assert_eq!(mine.len(), 1);
        assert_eq!(mine[0].source, SOURCE_APP);
        assert_eq!(mine[0].level, "info");
        assert!(mine[0].text.contains("hello app"));
        assert!(mine[0].text.contains("count=3"));
        assert!(!lines.iter().any(|l| l.text.contains("dropped")));
    }
}

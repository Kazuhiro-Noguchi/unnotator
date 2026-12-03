//! プロジェクトの信頼と、推奨の案内を閉じる記録の IPC（contracts/ipc-additions.md）。
//! 状態の保持と型の変換だけを行う薄い層。判定の中身は `unnotator_extensions::trust` と `ExtensionsState`。

use std::path::Path;

use serde::{Deserialize, Serialize};
use specta::Type;
use unnotator_extensions::registry::Origin;
use unnotator_extensions::trust;

use crate::extension_commands::ExtensionRuntime;
use crate::project_commands::IpcError;

/// `trust_status` の結果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct TrustStatusDto {
    pub trusted: bool,
    /// 導入済み（`Origin::Installed`）の拡張機能の数。導入ゼロなら聞かない、の判定に使う。
    pub installed_count: u32,
}

/// 案内の記録のキー。正規化できれば正規化した文字列、できなければ渡された文字列そのもの。
fn dismiss_key(folder: &str) -> String {
    trust::normalize_folder(Path::new(folder)).unwrap_or_else(|_| folder.to_owned())
}

pub fn status(rt: &ExtensionRuntime, folder: &str) -> TrustStatusDto {
    let trusted = match rt.state_snapshot() {
        Ok(state) => trust::is_trusted(&state, Path::new(folder)),
        Err(error) => {
            tracing::warn!(code = %error.code, "状態を読めないので、信頼しない");
            false
        }
    };
    let installed = rt
        .registry()
        .extensions()
        .iter()
        .filter(|e| e.origin == Origin::Installed)
        .count();
    TrustStatusDto {
        trusted,
        installed_count: u32::try_from(installed).unwrap_or(u32::MAX),
    }
}

/// 信頼する・取り消す。保存に失敗したら、状態は変わらず、失敗を返す（信頼しない）。
pub fn set(rt: &ExtensionRuntime, folder: &str, trusted: bool) -> Result<(), IpcError> {
    rt.with_state(|state| {
        if trusted {
            trust::trust_folder(state, Path::new(folder)).map(|_| ())
        } else {
            trust::untrust_folder(state, Path::new(folder));
            Ok(())
        }
    })
}

pub fn list(rt: &ExtensionRuntime) -> Vec<String> {
    match rt.state_snapshot() {
        Ok(state) => state.trusted_folders().to_vec(),
        Err(error) => {
            tracing::warn!(code = %error.code, "状態を読めないので、空として返す");
            Vec::new()
        }
    }
}

pub fn dismissed(rt: &ExtensionRuntime, folder: &str) -> Vec<String> {
    match rt.state_snapshot() {
        Ok(state) => state.dismissed(&dismiss_key(folder)).to_vec(),
        Err(error) => {
            tracing::warn!(code = %error.code, "状態を読めないので、空として返す");
            Vec::new()
        }
    }
}

pub fn dismiss(
    rt: &ExtensionRuntime,
    folder: &str,
    id: &str,
    dismissed: bool,
) -> Result<(), IpcError> {
    let key = dismiss_key(folder);
    rt.with_state(|state| state.dismiss(&key, id, dismissed))
}

// ---- Tauri のコマンド ----

#[tauri::command(async)]
#[specta::specta]
pub fn trust_status(rt: tauri::State<'_, ExtensionRuntime>, folder: String) -> TrustStatusDto {
    status(&rt, &folder)
}

#[tauri::command(async)]
#[specta::specta]
pub fn trust_set(
    rt: tauri::State<'_, ExtensionRuntime>,
    folder: String,
    trusted: bool,
) -> Result<(), IpcError> {
    set(&rt, &folder, trusted)
}

#[tauri::command(async)]
#[specta::specta]
pub fn trust_list(rt: tauri::State<'_, ExtensionRuntime>) -> Vec<String> {
    list(&rt)
}

#[tauri::command(async)]
#[specta::specta]
pub fn recommendations_dismissed(
    rt: tauri::State<'_, ExtensionRuntime>,
    folder: String,
) -> Vec<String> {
    dismissed(&rt, &folder)
}

#[tauri::command(async)]
#[specta::specta]
pub fn recommendations_dismiss(
    rt: tauri::State<'_, ExtensionRuntime>,
    folder: String,
    id: String,
    dismissed: bool,
) -> Result<(), IpcError> {
    dismiss(&rt, &folder, &id, dismissed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::unno_protocol::ServeState;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use unnotator_core::serve::{BlobStore, PreviewCache};
    use unnotator_extensions::paths::AppPaths;
    use unnotator_extensions::state::{ExtensionsState, MAX_DISMISSED_PER_FOLDER};

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let path =
                std::env::temp_dir().join(format!("unno-trustipc-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            for d in ["data", "cache", "work"] {
                std::fs::create_dir_all(path.join(d)).expect("作れる");
            }
            Self(path)
        }
        fn paths(&self) -> AppPaths {
            AppPaths::new(&self.0.join("data"), &self.0.join("cache"))
        }
        fn folder(&self, rel: &str) -> PathBuf {
            let p = self.0.join("work").join(rel);
            std::fs::create_dir_all(&p).expect("作れる");
            p
        }
        fn install(&self, id: &str) {
            let dir = self.paths().extension_dir(id, "1.0.0").expect("パス");
            std::fs::create_dir_all(dir.join("dist")).expect("作れる");
            let manifest = serde_json::json!({
                "id": id, "version": "1.0.0",
                "engines": { "unnotator": "^0.0.1" }, "main": "dist/index.js",
                "permissions": [],
            });
            std::fs::write(dir.join("unnotator-plugin.json"), manifest.to_string())
                .expect("書ける");
            std::fs::write(dir.join("dist/index.js"), "export {}").expect("書ける");
        }
        fn runtime(&self) -> ExtensionRuntime {
            let serve = ServeState::new(
                BlobStore::open(self.0.join("data/blobs")).expect("開ける"),
                PreviewCache::new(self.0.join("cache/previews")),
            );
            ExtensionRuntime::new(self.paths(), &serve)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn s(p: &Path) -> &str {
        p.to_str().expect("UTF-8")
    }

    #[test]
    fn dismissals_are_per_folder_and_reversible() {
        let t = Temp::new();
        let rt = t.runtime();
        let a = t.folder("a");
        let b = t.folder("b");
        assert!(dismissed(&rt, s(&a)).is_empty());
        dismiss(&rt, s(&a), "com.example.text", true).expect("書ける");
        dismiss(&rt, s(&a), "com.example.text", true).expect("重複しても成功");
        assert_eq!(dismissed(&rt, s(&a)), vec!["com.example.text"]);
        assert!(dismissed(&rt, s(&b)).is_empty());
        // 別の綴り（末尾の `.`）でも同じフォルダ。
        assert_eq!(dismissed(&rt, s(&a.join("."))), vec!["com.example.text"]);
        dismiss(&rt, s(&a), "com.example.text", false).expect("戻せる");
        assert!(dismissed(&rt, s(&a)).is_empty());
    }

    #[test]
    fn dismissals_are_capped_per_folder() {
        let t = Temp::new();
        let rt = t.runtime();
        let a = t.folder("a");
        for i in 0..(MAX_DISMISSED_PER_FOLDER + 5) {
            dismiss(&rt, s(&a), &format!("com.example.e{i}"), true).expect("書ける");
        }
        let ids = dismissed(&rt, s(&a));
        assert_eq!(ids.len(), MAX_DISMISSED_PER_FOLDER);
        assert!(!ids.contains(&"com.example.e0".to_owned()));
        assert!(ids.contains(&format!("com.example.e{}", MAX_DISMISSED_PER_FOLDER + 4)));
    }

    #[test]
    fn invalid_ids_are_rejected_and_nothing_is_written() {
        let t = Temp::new();
        let rt = t.runtime();
        let a = t.folder("a");
        for bad in ["", "Bad Id", "../x", "a/b", &"x".repeat(300)] {
            assert!(dismiss(&rt, s(&a), bad, true).is_err(), "{bad:?}");
        }
        assert!(dismissed(&rt, s(&a)).is_empty());
    }

    #[test]
    fn dismissals_survive_restart() {
        let t = Temp::new();
        let a = t.folder("a");
        {
            let rt = t.runtime();
            dismiss(&rt, s(&a), "com.example.text", true).expect("書ける");
        }
        let rt = t.runtime();
        assert_eq!(dismissed(&rt, s(&a)), vec!["com.example.text"]);
    }

    #[test]
    fn status_counts_installed_extensions() {
        let t = Temp::new();
        let a = t.folder("a");
        let rt = t.runtime();
        assert_eq!(
            status(&rt, s(&a)),
            TrustStatusDto {
                trusted: false,
                installed_count: 0
            }
        );
        t.install("com.example.one");
        t.install("com.example.two");
        let rt = t.runtime();
        assert_eq!(status(&rt, s(&a)).installed_count, 2);
        assert!(!status(&rt, s(&a)).trusted);
    }

    #[test]
    fn set_trusts_exactly_that_folder_and_lists_it() {
        let t = Temp::new();
        let rt = t.runtime();
        let proj = t.folder("proj");
        let child = t.folder("proj/child");
        let parent = t.0.join("work");
        assert!(list(&rt).is_empty());
        set(&rt, s(&proj), true).expect("書ける");
        assert!(status(&rt, s(&proj)).trusted);
        assert!(!status(&rt, s(&child)).trusted);
        assert!(!status(&rt, s(&parent)).trusted);
        assert_eq!(list(&rt).len(), 1);
        set(&rt, s(&proj), false).expect("書ける");
        assert!(!status(&rt, s(&proj)).trusted);
        assert!(list(&rt).is_empty());
    }

    #[test]
    fn trust_survives_restart() {
        let t = Temp::new();
        let proj = t.folder("proj");
        {
            let rt = t.runtime();
            set(&rt, s(&proj), true).expect("書ける");
        }
        let state = ExtensionsState::load(&t.paths().state_file());
        assert!(trust::is_trusted(&state, &proj));
        let rt = t.runtime();
        assert!(status(&rt, s(&proj)).trusted);
    }

    #[test]
    fn unresolvable_folder_is_untrusted_and_cannot_be_trusted() {
        let t = Temp::new();
        let rt = t.runtime();
        let missing = t.0.join("work/missing");
        assert!(!status(&rt, s(&missing)).trusted);
        assert!(set(&rt, s(&missing), true).is_err());
        assert!(list(&rt).is_empty());
    }

    #[test]
    fn failed_save_returns_error_and_does_not_trust() {
        let t = Temp::new();
        let rt = t.runtime();
        let proj = t.folder("proj");
        // 状態ファイルの場所をフォルダにして、保存を失敗させる。
        std::fs::create_dir_all(t.paths().state_file()).expect("作れる");
        assert!(set(&rt, s(&proj), true).is_err());
        assert!(!status(&rt, s(&proj)).trusted);
        assert!(list(&rt).is_empty());
        assert!(dismiss(&rt, s(&proj), "com.example.text", true).is_err());
        assert!(dismissed(&rt, s(&proj)).is_empty());
    }
}

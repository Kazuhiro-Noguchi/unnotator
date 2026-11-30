//! フォルダの信頼の判定。
//!
//! 信頼は「開いたフォルダそのもの」だけに効く（子・親・兄弟には効かない）。
//! 保存時も判定時も、同じ正規化（`canonicalize` + Windows の `\\?\` の除去）をした
//! パスの文字列の**完全一致**で比べる。
//!
//! 大文字小文字: こちらでは畳まない。`canonicalize` は、Windows では実体の綴り
//! （`GetFinalPathNameByHandle`）、macOS では実体の綴りに近いものを返すので、同じフォルダなら
//! 同じ文字列になる。それでも綴りが食い違うときは「一致しない」＝聞き直す側に倒す（安全側）。

use std::path::{Path, PathBuf};

use crate::error::ExtensionError;
use crate::state::ExtensionsState;

/// Windows の `canonicalize` が返す `\\?\C:\...` の接頭辞を外す（005 の `roots.rs` の `simplify` と同じ。
/// `\\?\UNC\...` はそのまま）。他の OS では何もしない。
fn simplify(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\")
            && !rest.starts_with("UNC\\")
        {
            return PathBuf::from(rest);
        }
    }
    path
}

/// フォルダのパスを正規化した文字列にする。
/// 存在しない・フォルダでない・文字列にできないときは `Err`（信頼しない側）。
pub fn normalize_folder(folder: &Path) -> Result<String, ExtensionError> {
    let canonical = simplify(std::fs::canonicalize(folder)?);
    if !canonical.is_dir() {
        return Err(ExtensionError::Invalid(format!(
            "フォルダではありません: {}",
            folder.display()
        )));
    }
    canonical.into_os_string().into_string().map_err(|_| {
        ExtensionError::Invalid(format!("パスを文字列にできません: {}", folder.display()))
    })
}

/// このフォルダは信頼済みか。正規化できなければ `false`。
pub fn is_trusted(state: &ExtensionsState, folder: &Path) -> bool {
    match normalize_folder(folder) {
        Ok(normalized) => state.is_trusted_raw(&normalized),
        Err(error) => {
            tracing::debug!(%error, "フォルダを正規化できないので、信頼しない");
            false
        }
    }
}

/// フォルダを信頼する（正規化したパスを保存する）。保存（`save`）は呼び出し側が行う。
/// 正規化できないフォルダは信頼できない。
pub fn trust_folder(state: &mut ExtensionsState, folder: &Path) -> Result<String, ExtensionError> {
    let normalized = normalize_folder(folder)?;
    state.trust(&normalized)?;
    Ok(normalized)
}

/// フォルダの信頼を取り消す。正規化できないとき（消えた・移動した）は、渡された文字列そのものでも探す。
pub fn untrust_folder(state: &mut ExtensionsState, folder: &Path) {
    if let Ok(normalized) = normalize_folder(folder) {
        state.untrust(&normalized);
    }
    if let Some(raw) = folder.to_str() {
        state.untrust(raw);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct Tmp(PathBuf);
    impl Tmp {
        fn new() -> Self {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let dir = std::env::temp_dir().join(format!("unno-trust-{}-{n}", std::process::id()));
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn dir(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(&p).unwrap();
            p
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn trusts_only_the_exact_folder() {
        let t = Tmp::new();
        let proj = t.dir("a/proj");
        let child = t.dir("a/proj/child");
        let sibling = t.dir("a/other");
        let parent = t.0.join("a");
        let mut state = ExtensionsState::default();
        assert!(!is_trusted(&state, &proj));
        trust_folder(&mut state, &proj).unwrap();
        assert!(is_trusted(&state, &proj));
        assert!(!is_trusted(&state, &child));
        assert!(!is_trusted(&state, &parent));
        assert!(!is_trusted(&state, &sibling));
    }

    #[test]
    fn trailing_separator_dot_and_dotdot_are_the_same_folder() {
        let t = Tmp::new();
        let proj = t.dir("proj");
        t.dir("other");
        let mut state = ExtensionsState::default();
        trust_folder(&mut state, &proj).unwrap();
        let sep = std::path::MAIN_SEPARATOR;
        assert!(is_trusted(
            &state,
            Path::new(&format!("{}{sep}", proj.display()))
        ));
        assert!(is_trusted(&state, &proj.join(".")));
        assert!(is_trusted(
            &state,
            &t.0.join("other").join("..").join("proj")
        ));
        assert_eq!(state.trusted_folders().len(), 1);
        // 別の綴りで信頼しても、重複しない。
        trust_folder(&mut state, &proj.join(".")).unwrap();
        assert_eq!(state.trusted_folders().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn symlink_resolves_to_the_same_folder() {
        let t = Tmp::new();
        let real = t.dir("real");
        let link = t.0.join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let mut state = ExtensionsState::default();
        trust_folder(&mut state, &real).unwrap();
        assert!(is_trusted(&state, &link));
        let mut other = ExtensionsState::default();
        trust_folder(&mut other, &link).unwrap();
        assert!(is_trusted(&other, &real));
        assert_eq!(other.trusted_folders(), state.trusted_folders());
    }

    #[test]
    fn missing_or_non_folder_is_not_trusted_and_cannot_be_trusted() {
        let t = Tmp::new();
        let missing = t.0.join("nope");
        let file = t.0.join("file.txt");
        fs::write(&file, "x").unwrap();
        let mut state = ExtensionsState::default();
        assert!(!is_trusted(&state, &missing));
        assert!(trust_folder(&mut state, &missing).is_err());
        assert!(trust_folder(&mut state, &file).is_err());
        assert!(state.trusted_folders().is_empty());
    }

    #[test]
    fn moving_or_renaming_breaks_trust() {
        let t = Tmp::new();
        let proj = t.dir("proj");
        let mut state = ExtensionsState::default();
        trust_folder(&mut state, &proj).unwrap();
        let renamed = t.0.join("renamed");
        fs::rename(&proj, &renamed).unwrap();
        assert!(!is_trusted(&state, &renamed));
        assert!(!is_trusted(&state, &proj));
        // 同じ名前で作り直した別のフォルダは、パスが同じなので一致する（パスで信頼する仕様）。
        fs::create_dir_all(&proj).unwrap();
        assert!(is_trusted(&state, &proj));
    }

    #[test]
    fn corrupted_record_trusts_nothing() {
        let t = Tmp::new();
        let proj = t.dir("proj");
        let file = t.0.join("extensions-state.json");
        let mut state = ExtensionsState::default();
        trust_folder(&mut state, &proj).unwrap();
        state.save(&file).unwrap();
        fs::write(&file, r#"{"trustedFolders": "broken"}"#).unwrap();
        let loaded = ExtensionsState::load(&file);
        assert!(!is_trusted(&loaded, &proj));
        fs::write(&file, "not json").unwrap();
        assert!(!is_trusted(&ExtensionsState::load(&file), &proj));
    }

    #[test]
    fn survives_save_and_load() {
        let t = Tmp::new();
        let proj = t.dir("proj");
        let file = t.0.join("extensions-state.json");
        let mut state = ExtensionsState::default();
        trust_folder(&mut state, &proj).unwrap();
        state.save(&file).unwrap();
        assert!(is_trusted(&ExtensionsState::load(&file), &proj));
    }

    #[test]
    fn untrust_removes_even_after_the_folder_is_gone() {
        let t = Tmp::new();
        let proj = t.dir("proj");
        let mut state = ExtensionsState::default();
        let stored = trust_folder(&mut state, &proj).unwrap();
        fs::remove_dir_all(&proj).unwrap();
        untrust_folder(&mut state, Path::new(&stored));
        assert!(state.trusted_folders().is_empty());
    }

    #[test]
    fn oldest_entries_are_dropped_over_the_limit() {
        let t = Tmp::new();
        let mut state = ExtensionsState::default();
        let first = t.dir("d0");
        trust_folder(&mut state, &first).unwrap();
        for i in 1..=crate::state::MAX_TRUSTED_FOLDERS {
            // 実フォルダを 1000 個作らず、状態へ直接絶対パスを足す。
            // 絶対パスは OS で形が違う（Windows は `/virtual/..` が絶対にならない）ので、一時フォルダの下に作る。
            let virtual_path = t.0.join(format!("virtual-{i}"));
            state.trust(&virtual_path.to_string_lossy()).unwrap();
        }
        assert_eq!(
            state.trusted_folders().len(),
            crate::state::MAX_TRUSTED_FOLDERS
        );
        assert!(!is_trusted(&state, &first));
    }

    #[cfg(any(windows, target_os = "macos"))]
    #[test]
    fn different_case_never_widens_trust() {
        // 大文字小文字を区別しないファイルシステムでは、同じ実体なら一致してもよいが、
        // 別のフォルダ（別の実体）が一致してはならない。
        let t = Tmp::new();
        let a = t.dir("Proj");
        let b = t.dir("proj-two");
        let mut state = ExtensionsState::default();
        trust_folder(&mut state, &a).unwrap();
        assert!(!is_trusted(&state, &b));
    }

    #[cfg(windows)]
    #[test]
    fn verbatim_prefix_is_removed() {
        let t = Tmp::new();
        let proj = t.dir("proj");
        let normalized = normalize_folder(&proj).unwrap();
        assert!(!normalized.starts_with(r"\\?\"));
    }
}

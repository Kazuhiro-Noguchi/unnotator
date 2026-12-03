//! 拡張機能の Python 環境の削除（research R7）。
//!
//! 消すのは `paths.python_env_dir(id, version)` だけ。`uv` のキャッシュ・ほかの拡張機能の環境・ログは消さない。
//! 環境は再作成できるもの。無い環境は成功（冪等）。

use std::fs;
use std::io;

use thiserror::Error;
use unnotator_extensions::error::ExtensionError;
use unnotator_extensions::paths::AppPaths;

/// 削除の結果。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemoveOutcome {
    /// 実際に環境のフォルダを消したか（もともと無ければ偽）。
    pub removed: bool,
}

#[derive(Debug, Error)]
pub enum RemoveError {
    /// ID・版がフォルダ名として使えない。何も消していない。
    #[error("環境を指す名前が不正です: {0}")]
    Invalid(#[from] ExtensionError),
    #[error("環境を削除できませんでした: {0}")]
    Io(#[from] io::Error),
}

/// `id` の `version` の環境を消す。
pub fn remove_env(paths: &AppPaths, id: &str, version: &str) -> Result<RemoveOutcome, RemoveError> {
    let dir = paths.python_env_dir(id, version)?;
    let meta = match fs::symlink_metadata(&dir) {
        Ok(meta) => meta,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            return Ok(RemoveOutcome { removed: false });
        }
        Err(e) => return Err(e.into()),
    };
    if meta.is_dir() {
        fs::remove_dir_all(&dir)?;
    } else {
        // シンボリックリンク・ファイル: 指す先は辿らず、それ自体だけを消す。
        fs::remove_file(&dir)?;
    }
    // 版が 1 つも残らなければ、空になった `<id>` のフォルダも片づける（空でなければ失敗して残る。無視してよい）。
    if let Some(parent) = dir.parent() {
        let _ = fs::remove_dir(parent);
    }
    tracing::info!(id, version, "python env removed");
    Ok(RemoveOutcome { removed: true })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            static N: AtomicU32 = AtomicU32::new(0);
            let dir = std::env::temp_dir().join(format!(
                "unno-remove-env-{}-{}",
                std::process::id(),
                N.fetch_add(1, Ordering::SeqCst)
            ));
            fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn setup(temp: &Temp) -> AppPaths {
        AppPaths::new(&temp.path().join("data"), &temp.path().join("cache"))
    }

    fn make_env(paths: &AppPaths, id: &str, version: &str) -> PathBuf {
        let dir = paths.python_env_dir(id, version).unwrap();
        fs::create_dir_all(dir.join("lib")).unwrap();
        fs::write(dir.join("lib").join("m.py"), "x").unwrap();
        dir
    }

    #[test]
    fn removes_only_that_environment() {
        let temp = Temp::new();
        let paths = setup(&temp);
        let target = make_env(&paths, "acme.one", "1.0.0");
        let other_version = make_env(&paths, "acme.one", "2.0.0");
        let other_ext = make_env(&paths, "acme.two", "1.0.0");
        let log = paths.python_log_file("acme.one").unwrap();
        fs::create_dir_all(log.parent().unwrap()).unwrap();
        fs::write(&log, "log").unwrap();
        let cache = temp.path().join("cache").join("uv");
        fs::create_dir_all(&cache).unwrap();
        fs::write(cache.join("wheel"), "w").unwrap();

        let outcome = remove_env(&paths, "acme.one", "1.0.0").unwrap();

        assert!(outcome.removed);
        assert!(!target.exists());
        assert!(other_version.join("lib").join("m.py").is_file());
        assert!(other_ext.join("lib").join("m.py").is_file());
        assert!(log.is_file());
        assert!(cache.join("wheel").is_file());
    }

    #[test]
    fn missing_environment_is_success_and_idempotent() {
        let temp = Temp::new();
        let paths = setup(&temp);
        assert_eq!(
            remove_env(&paths, "acme.one", "1.0.0").unwrap(),
            RemoveOutcome { removed: false }
        );
        make_env(&paths, "acme.one", "1.0.0");
        assert!(remove_env(&paths, "acme.one", "1.0.0").unwrap().removed);
        assert!(!remove_env(&paths, "acme.one", "1.0.0").unwrap().removed);
    }

    #[test]
    fn rejects_invalid_id_and_version_without_touching_anything() {
        let temp = Temp::new();
        let paths = setup(&temp);
        let keep = make_env(&paths, "acme.one", "1.0.0");
        for (id, version) in [
            ("", "1.0.0"),
            ("Acme", "1.0.0"),
            (".hidden", "1.0.0"),
            ("acme.one", ""),
            ("acme.one", "v1"),
            ("acme.one", "1.0.0/.."),
        ] {
            assert!(
                matches!(
                    remove_env(&paths, id, version),
                    Err(RemoveError::Invalid(_))
                ),
                "{id:?} {version:?}"
            );
        }
        assert!(keep.is_dir());
    }

    #[test]
    fn rejects_path_escapes() {
        let temp = Temp::new();
        let paths = setup(&temp);
        let envs = make_env(&paths, "acme.one", "1.0.0");
        let envs_root = envs.parent().unwrap().parent().unwrap().to_owned();
        let victim = temp.path().join("data").join("python").join("victim");
        fs::create_dir_all(&victim).unwrap();
        for (id, version) in [
            ("..", "1.0.0"),
            ("../..", "1.0.0"),
            ("acme.one/../../victim", "1.0.0"),
            ("acme.one", ".."),
            ("acme.one", "1.0.0/../../.."),
            ("acme.one\\..", "1.0.0"),
            ("/etc", "1.0.0"),
        ] {
            assert!(
                remove_env(&paths, id, version).is_err(),
                "{id:?} {version:?}"
            );
        }
        assert!(victim.is_dir());
        assert!(envs_root.is_dir());
        assert!(envs.is_dir());
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_environment_removes_only_the_link() {
        let temp = Temp::new();
        let paths = setup(&temp);
        let outside = temp.path().join("outside");
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("keep"), "k").unwrap();
        let link = paths.python_env_dir("acme.one", "1.0.0").unwrap();
        fs::create_dir_all(link.parent().unwrap()).unwrap();
        std::os::unix::fs::symlink(&outside, &link).unwrap();

        assert!(remove_env(&paths, "acme.one", "1.0.0").unwrap().removed);
        assert!(fs::symlink_metadata(&link).is_err());
        assert!(outside.join("keep").is_file());
    }
}

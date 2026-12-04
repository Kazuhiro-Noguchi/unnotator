//! 拡張機能が書く「アセットの追加」（`import.writeAsset`）の IPC。権限は `assets.write`。
//! 取り込みの入力のセッション（`fs.import`）に、書き込み先を結び付けて使う。拡張機能は書き込み先を選べない
//! （利用者が選んだ追加先だけ）。相対パスは拡張機能が決めるので、Rust が最後の門として検査する。
//! 上書きは許さない（拡張機能が書く件数は事前に分からず、既存のアノテーションを警告できないため）。

use std::collections::HashMap;
use std::sync::Mutex;

use crate::asset_add_commands::{AddConflict, AssetAddDone};
use crate::extension_commands::ExtensionRuntime;
use crate::project_commands::{IpcError, ProjectState};
use crate::transfer_commands::TransferState;

/// 書き込み先を持つセッションの置き場。
#[derive(Default)]
pub struct AssetSinkState {
    #[allow(dead_code)]
    sinks: Mutex<HashMap<String, ()>>,
}

fn unimplemented_err() -> IpcError {
    IpcError::reasoned("unimplemented", "unimplemented", "未実装")
}

impl AssetSinkState {
    /// 取り込みの入力のセッションに、書き込み先（プロジェクトのフォルダからの相対）と同名の扱いを結ぶ。
    #[allow(clippy::too_many_arguments)]
    pub fn attach(
        &self,
        _rt: &ExtensionRuntime,
        _transfer: &TransferState,
        _project: &ProjectState,
        _ext_id: &str,
        _session: &str,
        _dest: &str,
        _conflict: AddConflict,
    ) -> Result<(), IpcError> {
        Err(unimplemented_err())
    }

    /// 書き込み先の下の `rel_path` へ書く。持ち主の権限を毎回確かめる。
    pub fn write(
        &self,
        _rt: &ExtensionRuntime,
        _ext_id: &str,
        _session: &str,
        _rel_path: &str,
        _bytes: &[u8],
    ) -> Result<(), IpcError> {
        Err(unimplemented_err())
    }

    /// 書いたものだけを走査して登録し、件数を返す。成否によらず、結びつきは消える。
    pub fn finish(
        &self,
        _project: &ProjectState,
        _ext_id: &str,
        _session: &str,
    ) -> Result<AssetAddDone, IpcError> {
        Err(unimplemented_err())
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]
    use super::*;
    use crate::transfer_commands::ImportInput;
    use crate::transfer_commands::tests::{EXT, Env, env, open_proj};

    const ALL: &[&str] = &["fs.import", "assets.write"];

    /// 取り込みの入力を 1 つ開いて、そのセッションを返す。
    fn open_input(e: &Env) -> String {
        let src = e.out.join("src.txt");
        std::fs::write(&src, b"x").unwrap();
        e.transfer
            .import_open(&e.rt, EXT, "p", src.to_str().unwrap(), ImportInput::File)
            .unwrap()
            .session
    }

    fn project_dir(e: &Env) -> std::path::PathBuf {
        e._temp.0.join("project")
    }

    fn attach(
        e: &Env,
        sinks: &AssetSinkState,
        session: &str,
        dest: &str,
        conflict: AddConflict,
    ) -> Result<(), IpcError> {
        sinks.attach(&e.rt, &e.transfer, &e.project, EXT, session, dest, conflict)
    }

    #[test]
    fn writes_under_the_chosen_destination_and_registers_only_those() {
        let e = env(ALL, true);
        open_proj(&e);
        let s = open_input(&e);
        let sinks = AssetSinkState::default();
        attach(&e, &sinks, &s, "in/set", AddConflict::Rename).unwrap();
        sinks.write(&e.rt, EXT, &s, "a.png", b"AAA").unwrap();
        sinks.write(&e.rt, EXT, &s, "sub/b.png", b"BB").unwrap();
        let done = sinks.finish(&e.project, EXT, &s).unwrap();
        assert_eq!((done.added, done.rejected.len()), (2, 0));
        assert_eq!(done.scan.as_ref().unwrap().added, 2);
        assert_eq!(
            std::fs::read(project_dir(&e).join("in/set/sub/b.png")).unwrap(),
            b"BB"
        );
    }

    #[test]
    fn hostile_relative_paths_are_rejected_and_nothing_is_written() {
        let e = env(ALL, true);
        open_proj(&e);
        let s = open_input(&e);
        let sinks = AssetSinkState::default();
        attach(&e, &sinks, &s, "in", AddConflict::Rename).unwrap();
        for rel in [
            "../x.png",
            "/abs.png",
            "a/../../x.png",
            ".unnotator/p.db",
            "x?.png",
            "C:\\x.png",
            "a\0b.png",
            "a/./b.png",
        ] {
            let err = sinks.write(&e.rt, EXT, &s, rel, b"x").unwrap_err();
            assert_eq!(err.code, "path_rejected", "rel {rel:?}");
        }
        let done = sinks.finish(&e.project, EXT, &s).unwrap();
        assert_eq!(done.added, 0);
        assert!(!project_dir(&e).join("x.png").exists());
        assert!(!project_dir(&e).join("in").join("x.png").exists());
    }

    #[test]
    fn hostile_destinations_are_rejected_at_attach() {
        let e = env(ALL, true);
        open_proj(&e);
        let s = open_input(&e);
        let sinks = AssetSinkState::default();
        for dest in ["..", "../x", "/abs", ".unnotator", "a/../..", "x?y"] {
            let err = attach(&e, &sinks, &s, dest, AddConflict::Rename).unwrap_err();
            assert_eq!(err.code, "path_rejected", "dest {dest:?}");
        }
    }

    #[test]
    fn overwrite_is_never_allowed_for_extensions() {
        let e = env(ALL, true);
        open_proj(&e);
        let s = open_input(&e);
        let sinks = AssetSinkState::default();
        let err = attach(&e, &sinks, &s, "", AddConflict::Overwrite).unwrap_err();
        assert_eq!(err.code, "overwrite_not_allowed");
    }

    #[test]
    fn same_content_is_reused_and_different_content_follows_the_policy() {
        let e = env(ALL, true);
        open_proj(&e);
        std::fs::write(project_dir(&e).join("a.png"), b"MINE").unwrap();
        let s = open_input(&e);
        let sinks = AssetSinkState::default();
        attach(&e, &sinks, &s, "", AddConflict::Rename).unwrap();
        sinks.write(&e.rt, EXT, &s, "a.png", b"MINE").unwrap();
        sinks.write(&e.rt, EXT, &s, "a.png", b"THEIRS").unwrap();
        let done = sinks.finish(&e.project, EXT, &s).unwrap();
        assert_eq!((done.existing, done.renamed, done.added), (1, 1, 0));
        assert_eq!(
            std::fs::read(project_dir(&e).join("a.png")).unwrap(),
            b"MINE"
        );
        assert_eq!(
            std::fs::read(project_dir(&e).join("a (2).png")).unwrap(),
            b"THEIRS"
        );

        let s2 = open_input(&e);
        attach(&e, &sinks, &s2, "", AddConflict::Skip).unwrap();
        sinks.write(&e.rt, EXT, &s2, "a.png", b"OTHER").unwrap();
        let done = sinks.finish(&e.project, EXT, &s2).unwrap();
        assert_eq!(done.skipped, 1);
    }

    #[test]
    fn the_permission_is_required_at_attach_and_on_every_write() {
        let denied = env(&["fs.import"], true);
        open_proj(&denied);
        let s = open_input(&denied);
        let sinks = AssetSinkState::default();
        let err = attach(&denied, &sinks, &s, "", AddConflict::Rename).unwrap_err();
        assert_eq!(err.code, "permission_denied");

        let not_granted = env(ALL, false);
        open_proj(&not_granted);
        let s = open_input(&not_granted);
        let err = attach(&not_granted, &sinks, &s, "", AddConflict::Rename).unwrap_err();
        assert_eq!(err.code, "permission_denied");
    }

    #[test]
    fn only_the_owner_of_an_open_session_can_attach_write_and_finish() {
        let e = env(ALL, true);
        open_proj(&e);
        let s = open_input(&e);
        let sinks = AssetSinkState::default();
        let err = sinks
            .attach(
                &e.rt,
                &e.transfer,
                &e.project,
                "com.example.other",
                &s,
                "",
                AddConflict::Rename,
            )
            .unwrap_err();
        assert_eq!(err.code, "not_open");
        let err = attach(&e, &sinks, "no-such", "", AddConflict::Rename).unwrap_err();
        assert_eq!(err.code, "not_open");

        attach(&e, &sinks, &s, "", AddConflict::Rename).unwrap();
        let err = sinks
            .write(&e.rt, "com.example.other", &s, "a.png", b"x")
            .unwrap_err();
        assert_eq!(err.code, "not_open");
        let err = sinks
            .finish(&e.project, "com.example.other", &s)
            .unwrap_err();
        assert_eq!(err.code, "not_open");
        // 持ち主なら続けられる。終わると結びつきは消える
        sinks.write(&e.rt, EXT, &s, "a.png", b"x").unwrap();
        sinks.finish(&e.project, EXT, &s).unwrap();
        let err = sinks.write(&e.rt, EXT, &s, "b.png", b"x").unwrap_err();
        assert_eq!(err.code, "not_open");
    }

    #[test]
    fn writing_without_attaching_is_refused() {
        let e = env(ALL, true);
        open_proj(&e);
        let s = open_input(&e);
        let sinks = AssetSinkState::default();
        let err = sinks.write(&e.rt, EXT, &s, "a.png", b"x").unwrap_err();
        assert_eq!(err.code, "not_open");
    }
}

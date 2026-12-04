//! 拡張機能が書く「アセットの追加」（`import.writeAsset`）の IPC。権限は `assets.write`。
//! 取り込みの入力のセッション（`fs.import`）に、書き込み先を結び付けて使う。拡張機能は書き込み先を選べない
//! （利用者が選んだ追加先だけ）。相対パスは拡張機能が決めるので、Rust が最後の門として検査する。
//! 上書きは許さない（拡張機能が書く件数は事前に分からず、既存のアノテーションを警告できないため）。

use std::collections::HashMap;
use std::sync::Mutex;

use unnotator_core::assets::scan::{ScanPath, ScanScope};
use unnotator_extensions::asset_add::{
    AddOutcome, AssetAdder, ConflictPolicy, check_asset_relative,
};
use unnotator_extensions::transfer::TransferError;

use crate::asset_add_commands::{AddConflict, AssetAddDone};
use crate::asset_commands;
use crate::extension_commands::{ExtensionRuntime, ext_require_permission};
use crate::project_commands::{IpcError, ProjectState};
use crate::transfer_commands::TransferState;

/// 同時に書き込み先を持てるセッションの数（取り込みの入力の上限と同じ）。
const MAX_SINKS: usize = 16;

struct Sink {
    owner: String,
    adder: AssetAdder,
    dest: String,
    done: AssetAddDone,
    touched: Vec<String>,
}

/// 書き込み先を持つセッションの置き場。
#[derive(Default)]
pub struct AssetSinkState {
    sinks: Mutex<HashMap<String, Sink>>,
}

fn not_open() -> IpcError {
    IpcError::reasoned("not_open", "not_open", "セッションが開いていません")
}

fn lock_err<T>(_: T) -> IpcError {
    IpcError::reasoned("internal", "internal", "内部の状態を取れませんでした")
}

impl AssetSinkState {
    /// 取り込みの入力のセッションに、書き込み先（プロジェクトのフォルダからの相対）と同名の扱いを結ぶ。
    #[allow(clippy::too_many_arguments)]
    pub fn attach(
        &self,
        rt: &ExtensionRuntime,
        transfer: &TransferState,
        project: &ProjectState,
        ext_id: &str,
        session: &str,
        dest: &str,
        conflict: AddConflict,
    ) -> Result<(), IpcError> {
        if transfer.import_owner(session).as_deref() != Some(ext_id) {
            return Err(not_open());
        }
        ext_require_permission(rt, ext_id, "assets.write")?;
        let policy = match conflict {
            AddConflict::Rename => ConflictPolicy::Rename,
            AddConflict::Skip => ConflictPolicy::Skip,
            AddConflict::Overwrite => {
                return Err(IpcError::reasoned(
                    "overwrite_not_allowed",
                    "overwrite_not_allowed",
                    "拡張機能による追加では、上書きできません",
                ));
            }
        };
        if !dest.is_empty() {
            check_asset_relative(dest).map_err(TransferError::Path)?;
        }
        let folder = project.folder().ok_or_else(|| {
            IpcError::reasoned("not_open", "not_open", "プロジェクトが開いていません")
        })?;
        let adder = AssetAdder::new(&folder, policy)?;
        let mut sinks = self.sinks.lock().map_err(lock_err)?;
        if sinks.len() >= MAX_SINKS && !sinks.contains_key(session) {
            return Err(TransferError::LimitExceeded("開いている書き込み先の数").into());
        }
        sinks.insert(
            session.to_owned(),
            Sink {
                owner: ext_id.to_owned(),
                adder,
                dest: dest.to_owned(),
                done: empty_done(),
                touched: Vec::new(),
            },
        );
        Ok(())
    }

    /// 書き込み先の下の `rel_path` へ書く。持ち主の権限を毎回確かめる。
    pub fn write(
        &self,
        rt: &ExtensionRuntime,
        ext_id: &str,
        session: &str,
        rel_path: &str,
        bytes: &[u8],
    ) -> Result<(), IpcError> {
        let mut sinks = self.sinks.lock().map_err(lock_err)?;
        let sink = sinks.get_mut(session).ok_or_else(not_open)?;
        if sink.owner != ext_id {
            return Err(not_open());
        }
        ext_require_permission(rt, &sink.owner, "assets.write")?;
        // 拡張機能が決める相対パスは、それだけでも検査する（追加先との結合で `..` が相殺されないように）。
        check_asset_relative(rel_path).map_err(TransferError::Path)?;
        let rel = if sink.dest.is_empty() {
            rel_path.to_owned()
        } else {
            format!("{}/{rel_path}", sink.dest)
        };
        match sink.adder.write(&rel, bytes)? {
            AddOutcome::Added(r) => {
                sink.done.added += 1;
                sink.touched.push(r);
            }
            AddOutcome::Existing(_) => sink.done.existing += 1,
            AddOutcome::Renamed { to, .. } => {
                sink.done.renamed += 1;
                sink.touched.push(to);
            }
            AddOutcome::Skipped(_) => sink.done.skipped += 1,
            AddOutcome::Overwritten(r) => {
                sink.done.overwritten += 1;
                sink.touched.push(r);
            }
        }
        Ok(())
    }

    /// 書いたものだけを走査して登録し、件数を返す。成否によらず、結びつきは消える。
    pub fn finish(
        &self,
        project: &ProjectState,
        ext_id: &str,
        session: &str,
    ) -> Result<AssetAddDone, IpcError> {
        let sink = {
            let mut sinks = self.sinks.lock().map_err(lock_err)?;
            match sinks.get(session) {
                Some(s) if s.owner == ext_id => {}
                _ => return Err(not_open()),
            }
            sinks.remove(session).ok_or_else(not_open)?
        };
        let mut done = sink.done;
        if !sink.touched.is_empty() {
            let paths = sink
                .touched
                .into_iter()
                .map(|rel_path| ScanPath {
                    root_key: String::new(),
                    rel_path,
                })
                .collect();
            done.scan = Some(asset_commands::scan(
                project,
                ScanScope::Paths(paths),
                &|_| {},
            )?);
        }
        Ok(done)
    }
}

impl AssetSinkState {
    /// 結びつきを捨てる（入力を閉じるとき。書いたものは残る）。持ち主でなければ何もしない。
    pub fn discard(&self, ext_id: &str, session: &str) {
        if let Ok(mut sinks) = self.sinks.lock()
            && sinks.get(session).is_some_and(|s| s.owner == ext_id)
        {
            sinks.remove(session);
        }
    }
}

fn empty_done() -> AssetAddDone {
    AssetAddDone {
        added: 0,
        existing: 0,
        renamed: 0,
        skipped: 0,
        overwritten: 0,
        rejected: Vec::new(),
        links_ignored: 0,
        scan: None,
    }
}

/// Tauri のコマンド。
pub mod ipc {
    use super::AssetSinkState;
    use crate::asset_add_commands::{AddConflict, AssetAddDone};
    use crate::asset_commands::AssetsChanged;
    use crate::extension_commands::ExtensionRuntime;
    use crate::project_commands::{IpcError, ProjectState};
    use crate::transfer_commands::TransferState;

    #[tauri::command(async)]
    #[specta::specta]
    #[allow(clippy::too_many_arguments)]
    pub fn import_assets_attach(
        rt: tauri::State<'_, ExtensionRuntime>,
        transfer: tauri::State<'_, TransferState>,
        project: tauri::State<'_, ProjectState>,
        sinks: tauri::State<'_, AssetSinkState>,
        ext_id: String,
        session: String,
        dest: String,
        conflict: AddConflict,
    ) -> Result<(), IpcError> {
        sinks.attach(&rt, &transfer, &project, &ext_id, &session, &dest, conflict)
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn import_write_asset(
        rt: tauri::State<'_, ExtensionRuntime>,
        sinks: tauri::State<'_, AssetSinkState>,
        ext_id: String,
        session: String,
        rel_path: String,
        data: Vec<u8>,
    ) -> Result<(), IpcError> {
        sinks.write(&rt, &ext_id, &session, &rel_path, &data)
    }

    #[tauri::command(async)]
    #[specta::specta]
    pub fn import_assets_finish(
        app: tauri::AppHandle,
        project: tauri::State<'_, ProjectState>,
        sinks: tauri::State<'_, AssetSinkState>,
        ext_id: String,
        session: String,
    ) -> Result<AssetAddDone, IpcError> {
        use tauri_specta::Event;
        let done = sinks.finish(&project, &ext_id, &session)?;
        if let Some(summary) = &done.scan
            && let Some(changed) = AssetsChanged::from_summary(summary)
        {
            let _ = changed.emit(&app);
        }
        Ok(done)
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

//! 「アセットの追加」（外部のファイル・フォルダをプロジェクトのフォルダへコピーする）の IPC。
//! 下見（件数・上書きの影響）と実行を分ける。コピーの中身は `unnotator-extensions::asset_add`。

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use specta::Type;
use unnotator_core::assets::AssetImpact;
use unnotator_core::project::assets::ScanSummary;

use crate::project_commands::{IpcError, ProjectState};

/// 同じ場所に違う中身があるときの扱い。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "lowercase")]
pub enum AddConflict {
    Rename,
    Skip,
    Overwrite,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
pub struct AddRejected {
    pub path: String,
    pub reason: String,
}

/// 確認画面に出す下見。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AssetAddPlan {
    pub files: u32,
    pub bytes: f64,
    pub new: u32,
    pub existing: u32,
    /// 同じ場所に違う中身があるファイルの数。
    pub conflicts: u32,
    /// 上書きで影響を受ける、登録済みアセットごとの記録の件数。
    pub impact: Vec<AssetImpact>,
    pub rejected: Vec<AddRejected>,
    pub links_ignored: u32,
}

/// 実行の結果。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Type)]
pub struct AssetAddDone {
    pub added: u32,
    pub existing: u32,
    pub renamed: u32,
    pub skipped: u32,
    pub overwritten: u32,
    pub rejected: Vec<AddRejected>,
    pub links_ignored: u32,
    /// 追加のあとの、取り込み先だけの走査の結果。
    pub scan: Option<ScanSummary>,
}

/// 進捗（1 ファイル処理するごと）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AddProgress {
    pub files_done: u32,
    pub bytes_done: u64,
    pub current: String,
}

/// 追加元（利用者が選んだ実在のファイル・フォルダ）の下見。何も書かない。
pub fn plan(
    _state: &ProjectState,
    _sources: &[PathBuf],
    _dest: &str,
) -> Result<AssetAddPlan, IpcError> {
    Err(IpcError::reasoned(
        "unimplemented",
        "unimplemented",
        "未実装",
    ))
}

/// 追加を実行して、取り込み先だけを走査する。上書きは `confirm_overwrite` が真のときだけ。
pub fn run(
    _state: &ProjectState,
    _sources: &[PathBuf],
    _dest: &str,
    _conflict: AddConflict,
    _confirm_overwrite: bool,
    _progress: &mut dyn FnMut(AddProgress),
) -> Result<AssetAddDone, IpcError> {
    Err(IpcError::reasoned(
        "unimplemented",
        "unimplemented",
        "未実装",
    ))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used)]
    use super::*;
    use crate::asset_commands;
    use crate::project_commands::{Hooks, open_project, with_store};
    use std::path::Path;
    use std::sync::atomic::{AtomicU64, Ordering};
    use unnotator_core::assets::scan::ScanScope;
    use unnotator_core::assets::{AssetFilter, Page};
    use unnotator_core::command::{Command, Target};

    struct Env {
        root: PathBuf,
        state: ProjectState,
    }
    impl Env {
        fn new() -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let root =
                std::env::temp_dir().join(format!("unnotator-add-{}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            for sub in ["project", "recovery", "ext"] {
                std::fs::create_dir_all(root.join(sub)).unwrap();
            }
            let state = ProjectState::new(root.join("recovery"));
            open_project(&state, &root.join("project"), true, Hooks::default()).unwrap();
            Self { root, state }
        }
        fn project(&self) -> PathBuf {
            self.root.join("project")
        }
        fn ext(&self) -> PathBuf {
            self.root.join("ext")
        }
        fn scan_all(&self) {
            asset_commands::scan(&self.state, ScanScope::Full, &|_| {}).unwrap();
        }
        fn asset_paths(&self) -> Vec<(String, String)> {
            let page =
                asset_commands::list(&self.state, &AssetFilter::default(), &Page::first(100))
                    .unwrap();
            page.items.into_iter().map(|r| (r.id, r.rel_path)).collect()
        }
        fn annotate(&self, asset_id: &str) {
            with_store(&self.state, |store| {
                store.apply_command(Command::CreateAnnotation {
                    id: None,
                    target: Target {
                        asset_id: asset_id.to_owned(),
                        item: None,
                    },
                    annotation_type: "com.example.shape/shape".to_owned(),
                    type_version: None,
                    selector_json: "{}".to_owned(),
                    label_id: None,
                    attributes_json: None,
                    summary: None,
                    z_order: None,
                    source: None,
                })
            })
            .unwrap();
        }
    }
    impl Drop for Env {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn write(path: &Path, bytes: &[u8]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }

    fn no_progress() -> impl FnMut(AddProgress) {
        |_| {}
    }

    #[test]
    fn plan_counts_and_reports_the_impact_of_overwriting() {
        let e = Env::new();
        write(&e.project().join("photos/a.png"), b"MINE");
        e.scan_all();
        let id = e.asset_paths()[0].0.clone();
        e.annotate(&id);
        write(&e.ext().join("set/a.png"), b"THEIRS");
        write(&e.ext().join("set/b.png"), b"B");

        let plan = plan(&e.state, &[e.ext().join("set")], "photos").unwrap();
        assert_eq!(
            (plan.files, plan.new, plan.existing, plan.conflicts),
            (2, 1, 0, 0)
        );

        write(&e.ext().join("one/a.png"), b"THEIRS");
        let plan = plan_for(&e, &[e.ext().join("one/a.png")], "photos");
        assert_eq!(plan.conflicts, 1);
        assert_eq!(plan.impact.len(), 1);
        assert_eq!(
            (plan.impact[0].annotations, plan.impact[0].rel_path.as_str()),
            (1, "photos/a.png")
        );
    }

    fn plan_for(e: &Env, sources: &[PathBuf], dest: &str) -> AssetAddPlan {
        plan(&e.state, sources, dest).unwrap()
    }

    #[test]
    fn run_copies_registers_only_the_destination_and_reports() {
        let e = Env::new();
        write(&e.project().join("other/keep.png"), b"K");
        e.scan_all();
        write(&e.ext().join("set/x.png"), b"X");
        write(&e.ext().join("set/sub/y.png"), b"Y");
        write(&e.ext().join("solo.png"), b"S");

        let done = run(
            &e.state,
            &[e.ext().join("set"), e.ext().join("solo.png")],
            "in",
            AddConflict::Rename,
            false,
            &mut no_progress(),
        )
        .unwrap();
        assert_eq!((done.added, done.rejected.len()), (3, 0));
        assert_eq!(done.scan.as_ref().unwrap().added, 3);
        let mut paths: Vec<_> = e.asset_paths().into_iter().map(|(_, p)| p).collect();
        paths.sort();
        assert_eq!(
            paths,
            [
                "in/set/sub/y.png",
                "in/set/x.png",
                "in/solo.png",
                "other/keep.png"
            ]
        );
    }

    #[test]
    fn overwrite_needs_confirmation_and_keeps_the_asset_id_and_annotations() {
        let e = Env::new();
        write(&e.project().join("a.png"), b"MINE");
        e.scan_all();
        let id = e.asset_paths()[0].0.clone();
        e.annotate(&id);
        write(&e.ext().join("a.png"), b"THEIRS!");

        let err = run(
            &e.state,
            &[e.ext().join("a.png")],
            "",
            AddConflict::Overwrite,
            false,
            &mut no_progress(),
        )
        .unwrap_err();
        assert_eq!(err.code, "overwrite_unconfirmed");
        assert_eq!(std::fs::read(e.project().join("a.png")).unwrap(), b"MINE");

        let done = run(
            &e.state,
            &[e.ext().join("a.png")],
            "",
            AddConflict::Overwrite,
            true,
            &mut no_progress(),
        )
        .unwrap();
        assert_eq!(done.overwritten, 1);
        assert_eq!(
            std::fs::read(e.project().join("a.png")).unwrap(),
            b"THEIRS!"
        );
        assert_eq!(e.asset_paths()[0].0, id);
        let impact = with_store(&e.state, |s| s.overwrite_impact(&["a.png".to_owned()])).unwrap();
        assert_eq!(impact[0].annotations, 1);
    }

    #[test]
    fn rename_keeps_both_and_skip_keeps_only_the_existing_one() {
        let e = Env::new();
        write(&e.project().join("a.png"), b"MINE");
        e.scan_all();
        write(&e.ext().join("a.png"), b"THEIRS");
        let done = run(
            &e.state,
            &[e.ext().join("a.png")],
            "",
            AddConflict::Rename,
            false,
            &mut no_progress(),
        )
        .unwrap();
        assert_eq!(done.renamed, 1);
        assert_eq!(
            std::fs::read(e.project().join("a (2).png")).unwrap(),
            b"THEIRS"
        );
        let done = run(
            &e.state,
            &[e.ext().join("a.png")],
            "",
            AddConflict::Skip,
            false,
            &mut no_progress(),
        )
        .unwrap();
        assert_eq!(done.skipped, 1);
        assert_eq!(std::fs::read(e.project().join("a.png")).unwrap(), b"MINE");
    }

    #[test]
    fn hostile_destinations_and_sources_are_refused_without_writing() {
        let e = Env::new();
        write(&e.ext().join("a.png"), b"A");
        for dest in [
            "..",
            "../x",
            "/abs",
            "a/../../x",
            ".unnotator",
            "x?y",
            "C:\\x",
            "a\0b",
        ] {
            let err = run(
                &e.state,
                &[e.ext().join("a.png")],
                dest,
                AddConflict::Rename,
                false,
                &mut no_progress(),
            )
            .unwrap_err();
            assert_eq!(err.code, "path_rejected", "dest {dest:?}");
        }
        // プロジェクトの中のフォルダを元にはできない（重なり）
        let err = run(
            &e.state,
            &[e.project()],
            "",
            AddConflict::Rename,
            false,
            &mut no_progress(),
        )
        .unwrap_err();
        assert_eq!(err.code, "path_rejected");
        assert_eq!(
            std::fs::read_dir(e.project())
                .unwrap()
                .filter(|x| { x.as_ref().unwrap().file_name() != ".unnotator" })
                .count(),
            0
        );
    }

    #[test]
    fn cancel_before_start_writes_nothing() {
        let e = Env::new();
        write(&e.ext().join("a.png"), b"A");
        e.state.add_cancel().store(true, Ordering::SeqCst);
        let err = run(
            &e.state,
            &[e.ext().join("a.png")],
            "",
            AddConflict::Rename,
            false,
            &mut no_progress(),
        )
        .unwrap_err();
        assert_eq!(err.code, "cancelled");
        assert!(!e.project().join("a.png").exists());
    }

    #[test]
    fn without_a_project_it_fails_with_not_open() {
        let e = Env::new();
        let other = ProjectState::new(e.root.join("recovery"));
        let err = plan(&other, &[e.ext()], "").unwrap_err();
        assert_eq!(err.code, "not_open");
    }
}

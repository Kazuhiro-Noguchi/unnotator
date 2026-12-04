//! 「アセットの追加」（外部のファイル・フォルダをプロジェクトのフォルダへコピーする）の IPC。
//! 下見（件数・上書きの影響）と実行を分ける。コピーの中身は `unnotator-extensions::asset_add`。

use std::path::PathBuf;
use std::sync::atomic::AtomicBool;

use serde::{Deserialize, Serialize};
use specta::Type;
use unnotator_core::assets::AssetImpact;
use unnotator_core::assets::scan::{ScanPath, ScanScope};
use unnotator_core::project::assets::ScanSummary;
use unnotator_extensions::asset_add::{
    AddOutcome, AssetAdder, ConflictPolicy, PlanReport, check_asset_relative,
};
use unnotator_extensions::transfer::{PathReason, TransferError};

use crate::asset_commands;
use crate::project_commands::{IpcError, ProjectState, with_store};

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

fn count(n: u64) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

fn not_open() -> IpcError {
    IpcError::reasoned("not_open", "not_open", "プロジェクトが開いていません")
}

fn join(dest: &str, name: &str) -> String {
    if dest.is_empty() {
        name.to_owned()
    } else {
        format!("{dest}/{name}")
    }
}

/// 追加先（プロジェクトのフォルダからの相対。空ならフォルダ直下）を、文字列だけで検査する。
fn check_dest(dest: &str) -> Result<(), IpcError> {
    if dest.is_empty() {
        return Ok(());
    }
    check_asset_relative(dest).map_err(|reason| TransferError::Path(reason).into())
}

/// 追加元の 1 件。
enum Source {
    File { rel: String, path: PathBuf },
    Folder { prefix: String, path: PathBuf },
}

/// 追加元を検査して、追加先での名前を決める。シンボリックリンクは追わない。
fn resolve_sources(sources: &[PathBuf], dest: &str) -> Result<Vec<Source>, IpcError> {
    let mut out = Vec::new();
    for path in sources {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or(TransferError::Path(PathReason::InvalidChar))?;
        let rel = join(dest, name);
        check_asset_relative(&rel).map_err(TransferError::Path)?;
        let meta = std::fs::symlink_metadata(path).map_err(TransferError::from)?;
        if meta.file_type().is_symlink() {
            return Err(TransferError::Path(PathReason::SymlinkEscape).into());
        }
        if meta.is_dir() {
            out.push(Source::Folder {
                prefix: rel,
                path: path.clone(),
            });
        } else if meta.is_file() {
            out.push(Source::File {
                rel,
                path: path.clone(),
            });
        } else {
            return Err(IpcError::reasoned(
                "io",
                "io",
                "ファイルでもフォルダでもありません",
            ));
        }
    }
    Ok(out)
}

fn rejected(list: Vec<(String, String)>) -> Vec<AddRejected> {
    list.into_iter()
        .map(|(path, reason)| AddRejected { path, reason })
        .collect()
}

/// 追加元（利用者が選んだ実在のファイル・フォルダ）の下見。何も書かない。
pub fn plan(
    state: &ProjectState,
    sources: &[PathBuf],
    dest: &str,
) -> Result<AssetAddPlan, IpcError> {
    let folder = state.folder().ok_or_else(not_open)?;
    check_dest(dest)?;
    let adder = AssetAdder::new(&folder, ConflictPolicy::Skip)?;
    let never = AtomicBool::new(false);
    let mut total = PlanReport::default();
    for source in resolve_sources(sources, dest)? {
        let one = match &source {
            Source::File { rel, path } => adder.plan_file(rel, path, &never)?,
            Source::Folder { prefix, path } => adder.plan_folder(path, Some(prefix), &never)?,
        };
        total.files += one.files;
        total.bytes = total.bytes.saturating_add(one.bytes);
        total.new += one.new;
        total.existing += one.existing;
        total.conflicts.extend(one.conflicts);
        total.rejected.extend(one.rejected);
        total.links_ignored += one.links_ignored;
    }
    let impact = if total.conflicts.is_empty() {
        Vec::new()
    } else {
        with_store(state, |store| store.overwrite_impact(&total.conflicts))?
    };
    Ok(AssetAddPlan {
        files: count(total.files),
        bytes: total.bytes as f64,
        new: count(total.new),
        existing: count(total.existing),
        conflicts: count(total.conflicts.len() as u64),
        impact,
        rejected: rejected(total.rejected),
        links_ignored: count(total.links_ignored),
    })
}

/// 追加を実行して、取り込み先だけを走査する。上書きは `confirm_overwrite` が真のときだけ。
/// 中断・失敗のときも、それまでに書いたぶんは走査して登録する。
pub fn run(
    state: &ProjectState,
    sources: &[PathBuf],
    dest: &str,
    conflict: AddConflict,
    confirm_overwrite: bool,
    progress: &mut dyn FnMut(AddProgress),
) -> Result<AssetAddDone, IpcError> {
    let folder = state.folder().ok_or_else(not_open)?;
    check_dest(dest)?;
    if conflict == AddConflict::Overwrite && !confirm_overwrite {
        return Err(IpcError::reasoned(
            "overwrite_unconfirmed",
            "overwrite_unconfirmed",
            "上書きは、確認のあとだけ実行できます",
        ));
    }
    let resolved = resolve_sources(sources, dest)?;
    let policy = match conflict {
        AddConflict::Rename => ConflictPolicy::Rename,
        AddConflict::Skip => ConflictPolicy::Skip,
        AddConflict::Overwrite => ConflictPolicy::Overwrite,
    };
    let mut adder = AssetAdder::new(&folder, policy)?;

    let mut done = AssetAddDone {
        added: 0,
        existing: 0,
        renamed: 0,
        skipped: 0,
        overwritten: 0,
        rejected: Vec::new(),
        links_ignored: 0,
        scan: None,
    };
    let mut touched: Vec<ScanPath> = Vec::new();
    let mut files_done = 0u32;
    let mut bytes_done = 0u64;
    let cancel = state.add_cancel();
    let mut failure: Option<IpcError> = None;

    for source in &resolved {
        let step: Result<(), TransferError> = match source {
            Source::File { rel, path } => {
                let size = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
                adder.copy_file(rel, path, cancel).map(|outcome| {
                    match outcome {
                        AddOutcome::Added(r) => {
                            done.added += 1;
                            touched.push(scan_path(r));
                        }
                        AddOutcome::Existing(_) => done.existing += 1,
                        AddOutcome::Renamed { to, .. } => {
                            done.renamed += 1;
                            touched.push(scan_path(to));
                        }
                        AddOutcome::Skipped(_) => done.skipped += 1,
                        AddOutcome::Overwritten(r) => {
                            done.overwritten += 1;
                            touched.push(scan_path(r));
                        }
                    }
                    files_done += 1;
                    bytes_done += size;
                    progress(AddProgress {
                        files_done,
                        bytes_done,
                        current: rel.clone(),
                    });
                })
            }
            Source::Folder { prefix, path } => {
                touched.push(scan_path(prefix.clone()));
                let (base_files, base_bytes) = (files_done, bytes_done);
                let result = adder.copy_folder(path, Some(prefix), cancel, &mut |p| {
                    progress(AddProgress {
                        files_done: base_files + count(p.files_done),
                        bytes_done: base_bytes + p.bytes_done,
                        current: p.current,
                    });
                });
                result.map(|report| {
                    done.added += count(report.added);
                    done.existing += count(report.existing);
                    done.renamed += count(report.renamed);
                    done.skipped += count(report.skipped);
                    done.overwritten += count(report.overwritten);
                    done.links_ignored += count(report.links_ignored);
                    done.rejected.extend(rejected(report.rejected));
                    files_done = base_files
                        + count(
                            report.added
                                + report.existing
                                + report.renamed
                                + report.skipped
                                + report.overwritten,
                        );
                })
            }
        };
        if let Err(error) = step {
            failure = Some(error.into());
            break;
        }
    }

    if !touched.is_empty() {
        let summary = asset_commands::scan(state, ScanScope::Paths(touched), &|_| {});
        match summary {
            Ok(summary) => done.scan = Some(summary),
            Err(error) if failure.is_none() => failure = Some(error),
            Err(_) => {}
        }
    }
    match failure {
        Some(error) => Err(error),
        None => Ok(done),
    }
}

fn scan_path(rel_path: String) -> ScanPath {
    ScanPath {
        root_key: String::new(),
        rel_path,
    }
}

/// 追加の進み具合の通知。
#[derive(Debug, Clone, Serialize, Deserialize, Type, tauri_specta::Event)]
pub struct AssetAddProgressEvent {
    pub files_done: u32,
    pub bytes_done: f64,
    pub current: String,
}

#[tauri::command(async)]
#[specta::specta]
pub fn asset_add_plan(
    state: tauri::State<'_, ProjectState>,
    sources: Vec<String>,
    dest: String,
) -> Result<AssetAddPlan, IpcError> {
    let sources: Vec<PathBuf> = sources.into_iter().map(PathBuf::from).collect();
    plan(&state, &sources, &dest)
}

#[tauri::command(async)]
#[specta::specta]
pub fn asset_add_run(
    app: tauri::AppHandle,
    state: tauri::State<'_, ProjectState>,
    sources: Vec<String>,
    dest: String,
    conflict: AddConflict,
    confirm_overwrite: bool,
) -> Result<AssetAddDone, IpcError> {
    use tauri_specta::Event;
    state
        .add_cancel()
        .store(false, std::sync::atomic::Ordering::SeqCst);
    let sources: Vec<PathBuf> = sources.into_iter().map(PathBuf::from).collect();
    let progress_app = app.clone();
    let done = run(
        &state,
        &sources,
        &dest,
        conflict,
        confirm_overwrite,
        &mut move |p| {
            let _ = AssetAddProgressEvent {
                files_done: p.files_done,
                bytes_done: p.bytes_done as f64,
                current: p.current,
            }
            .emit(&progress_app);
        },
    )?;
    if let Some(summary) = &done.scan
        && let Some(changed) = asset_commands::AssetsChanged::from_summary(summary)
    {
        let _ = changed.emit(&app);
    }
    Ok(done)
}

#[tauri::command(async)]
#[specta::specta]
pub fn asset_add_cancel(state: tauri::State<'_, ProjectState>) {
    state
        .add_cancel()
        .store(true, std::sync::atomic::Ordering::SeqCst);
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
            (2, 2, 0, 0)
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

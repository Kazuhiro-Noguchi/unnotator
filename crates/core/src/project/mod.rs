//! プロジェクトフォルダ（`.unnotator/`）の作成・オープン・クローズと、開いている間の状態。
//!
//! 編集は作業用の複製（`working.db`、WAL）に書き、確定した操作を `journal.db` へ追記する。
//! `project.db` を書くのは、保存の名前の置き換えだけ（research.md R4・R7）。

pub mod assets;
pub mod layout;
pub mod lock;
pub mod save;
pub mod state;

use std::path::{Path, PathBuf};

use rusqlite::Connection;

use crate::assets::media::MediaRules;
use crate::assets::scan::ScanOptions;
use crate::clock::{Clock, SystemClock};
use crate::command::Command;
use crate::command::apply::{Ctx, run};
use crate::command::label::{self, LabelUsage};
use crate::db::migrate::{Migration, PROJECT_MIGRATIONS, apply_all, latest_version, migrate};
use crate::db::{classify, open_connection, open_wal_connection};
use crate::error::StoreError;
use crate::event::{ChangeObserver, ChangeSet, EventHub, Origin};
use crate::history::recorder::{Recorder, RowOp, apply_changed_columns, apply_redo, apply_undo};
use crate::history::{UNDO_LIMIT, UndoEntry, UndoStack, UndoState};
use crate::id::{IdGenerator, UuidV7Generator};
use crate::recovery::candidate::{Inspection, RecoveryCandidate, file_stamp, inspect};
use crate::recovery::journal::{
    Journal, NewEntry, SessionInfo, inverted, ops_from_json, ops_to_json,
};
use crate::recovery::{corrupt_dir_for, journal_path, recovery_dir_for, working_path};
use crate::settings::Settings;
use crate::transfer::scope::{ResolvedScope, TransferScope, TypeCount, resolve_scope, type_counts};
use crate::transfer::staging::{ImportStaging, STAGING_COMMAND_LIMIT, StagingState};
use layout::ProjectLayout;
use lock::ProjectLock;
use save::{SaveJob, SaveOutcome};

pub use crate::recovery::candidate::RecoveryUnusable;
pub use state::SaveState;

/// 時刻と ID の生成を差し替えるための設定（テスト用）。既定は実際の時刻と UUID v7。
pub struct StoreConfig {
    pub clock: Box<dyn Clock>,
    pub ids: Box<dyn IdGenerator>,
    /// 移行の列。既定は契約の `PROJECT_MIGRATIONS`。テストで版を足した列に差し替える。
    pub migrations: &'static [Migration],
    /// 作業用データの置き場（`src-tauri` では `<app_data_dir>/recovery`）。
    pub recovery_root: PathBuf,
}

impl StoreConfig {
    pub fn new(recovery_root: impl Into<PathBuf>) -> Self {
        Self {
            clock: Box::new(SystemClock),
            ids: Box::new(UuidV7Generator::default()),
            migrations: PROJECT_MIGRATIONS,
            recovery_root: recovery_root.into(),
        }
    }
}

/// 閉じるときの、未保存の変更の扱い。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CloseAction {
    /// 保存して閉じる。
    Save,
    /// 保存しないで閉じる（未保存の変更は捨てる）。
    Discard,
}

/// 閉じられなかった。`store` から、そのまま使い続けられる（「閉じるのをやめる」）。
#[derive(Debug)]
pub struct CloseFailed {
    pub store: ProjectStore,
    pub error: StoreError,
}

/// 開いた結果。
// 開くときに 1 回だけ作って、すぐに取り出して使う値なので、箱に入れない。
#[allow(clippy::large_enum_variant)]
#[derive(Debug)]
pub enum OpenOutcome {
    Opened {
        store: ProjectStore,
        /// 読めない作業用データを退避したときだけ。
        recovery_unusable: Option<RecoveryUnusable>,
    },
    /// 前回の作業用データが残っている。`restore` か `discard` を選ぶ。
    RecoveryAvailable(PendingRecovery),
}

/// 編集の抑止。取り込みの作業場を持つ間、持ち主以外の編集・保存・開閉を `Busy` で拒む（研究 R2）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EditLock {
    /// 持ち主の拡張機能 ID。
    pub owner: String,
}

/// `Busy` の理由コード（取り込み中）。
pub const IMPORT_IN_PROGRESS: &str = "import_in_progress";

type StateSubscriber = Box<dyn Fn(&SaveState) + Send>;

/// 開いているプロジェクト。開いている間は `.unnotator/lock` を保持する。
pub struct ProjectStore {
    // フィールドの順が Drop の順。接続を閉じてからロックを解放する。
    conn: Connection,
    journal: Journal,
    lock: ProjectLock,
    layout: ProjectLayout,
    recovery_dir: PathBuf,
    project_id: String,
    migrations: &'static [Migration],
    migrated_from: Option<u32>,
    clock: Box<dyn Clock>,
    ids: Box<dyn IdGenerator>,
    undo: UndoStack,
    hub: EventHub,
    /// 適用・Undo・Redo のたびに増える通し番号。
    seq: u32,
    unsaved: u32,
    last_change_at: Option<i64>,
    saving: bool,
    /// `project.db` へまだ書けていない、走査の結果（保存中・書き込みの失敗のときに溜める）。
    pending_sync: Vec<RowOp>,
    /// 直前の `apply_command` で、食い違いなどのため飛ばした行の数（`SyncAssets`）。
    last_sync_skipped: u32,
    media_rules: MediaRules,
    scan_options: ScanOptions,
    scanning: bool,
    settings: Settings,
    state_subscribers: Vec<StateSubscriber>,
    /// 取り込みの作業場（メモリのみ。DB・journal には書かない）。あるあいだは編集を止める。
    staging: Option<ImportStaging>,
    edit_lock: Option<EditLock>,
}

impl std::fmt::Debug for ProjectStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProjectStore")
            .field("folder", &self.layout.folder)
            .field("project_id", &self.project_id)
            .finish_non_exhaustive()
    }
}

fn check_folder(folder: &Path) -> Result<(), StoreError> {
    if !folder.exists() {
        return Err(StoreError::NotFound(format!(
            "フォルダがありません: {}",
            folder.display()
        )));
    }
    if !folder.is_dir() {
        return Err(StoreError::Io(std::io::Error::new(
            std::io::ErrorKind::NotADirectory,
            format!("フォルダではありません: {}", folder.display()),
        )));
    }
    Ok(())
}

fn meta_value(conn: &Connection, key: &str) -> Result<Option<String>, StoreError> {
    match conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |row| {
        row.get::<_, String>(0)
    }) {
        Ok(value) => Ok(Some(value)),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(error) => Err(classify(error)),
    }
}

fn json_of<T: serde::Serialize>(value: &T) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "{}".to_owned())
}

/// 作業用の複製を作って開く（R6）。一時名に書いて、完了してから名前を変える。
fn copy_working_copy(project_db: &Path, dir: &Path) -> Result<Connection, StoreError> {
    std::fs::create_dir_all(dir)?;
    let working = working_path(dir);
    let temporary = dir.join("working.db.tmp");
    std::fs::copy(project_db, &temporary)?;
    std::fs::rename(&temporary, &working)?;
    open_wal_connection(&working)
}

/// 開いた直後のセッションに必要な部品。
struct Parts {
    lock: ProjectLock,
    layout: ProjectLayout,
    dir: PathBuf,
    project_id: String,
    migrations: &'static [Migration],
    migrated_from: Option<u32>,
    clock: Box<dyn Clock>,
    ids: Box<dyn IdGenerator>,
}

impl ProjectStore {
    /// 新しいプロジェクトを作って開く。
    pub fn create(folder: &Path, config: StoreConfig) -> Result<Self, StoreError> {
        let StoreConfig {
            clock,
            mut ids,
            migrations,
            recovery_root,
        } = config;
        check_folder(folder)?;
        let layout = ProjectLayout::new(folder);
        std::fs::create_dir_all(&layout.dir)?;
        let lock = ProjectLock::acquire(&layout.lock)?;
        if layout.db.exists() {
            return Err(StoreError::AlreadyExists);
        }

        let conn = open_connection(&layout.db)?;
        let project_id = match Self::initialize(&conn, clock.as_ref(), ids.as_mut(), migrations) {
            Ok(project_id) => project_id,
            Err(error) => {
                // 作りかけのファイルを残さない。
                drop(conn);
                let _ = std::fs::remove_file(&layout.db);
                return Err(error);
            }
        };
        drop(conn);

        // 同じ場所に、以前のプロジェクトの作業用データが残っていれば、別のものとして退避する。
        let dir = recovery_dir_for(&recovery_root, folder);
        if dir.exists() {
            let _ = std::fs::rename(
                &dir,
                corrupt_dir_for(&recovery_root, folder, clock.now_ms()),
            );
        }
        let result = Self::start_session(Parts {
            lock,
            layout,
            dir: dir.clone(),
            project_id,
            migrations,
            migrated_from: None,
            clock,
            ids,
        });
        if result.is_err() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        result
    }

    /// 空の DB に契約の構造を作り、`meta` を書く。
    fn initialize(
        conn: &Connection,
        clock: &dyn Clock,
        ids: &mut dyn IdGenerator,
        migrations: &[Migration],
    ) -> Result<String, StoreError> {
        let now = clock.now_ms();
        let project_id = ids.next_id(conn, now)?;
        apply_all(conn, migrations)?;
        let tx = conn.unchecked_transaction()?;
        for (key, value) in [
            (
                "schema_version",
                latest_version(PROJECT_MIGRATIONS).to_string(),
            ),
            ("project_id", project_id.clone()),
            ("created_at", now.to_string()),
            ("app_version", env!("CARGO_PKG_VERSION").to_owned()),
        ] {
            tx.execute(
                "INSERT INTO meta (key, value) VALUES (?1, ?2)",
                [key, value.as_str()],
            )?;
        }
        tx.commit()?;
        Ok(project_id)
    }

    /// 既存のプロジェクトを開く。前回の作業用データが残っていれば、復元の候補を返す。
    pub fn open(folder: &Path, config: StoreConfig) -> Result<OpenOutcome, StoreError> {
        check_folder(folder)?;
        let layout = ProjectLayout::new(folder);
        if !layout.db.is_file() {
            return Err(StoreError::NotFound(format!(
                "プロジェクトがありません: {}",
                layout.db.display()
            )));
        }
        // ロックを取れた = 前回のセッションの持ち主はもう存在しない（R2）
        let lock = ProjectLock::acquire(&layout.lock)?;
        let dir = recovery_dir_for(&config.recovery_root, folder);

        let mut recovery_unusable = None;
        match inspect(&dir, &layout.db) {
            Inspection::Missing => {}
            Inspection::Residue => {
                std::fs::remove_dir_all(&dir)?;
            }
            Inspection::Unusable(reason) => {
                let moved_to =
                    corrupt_dir_for(&config.recovery_root, folder, config.clock.now_ms());
                std::fs::rename(&dir, &moved_to)?;
                tracing::warn!(?moved_to, %reason, "読めない作業用データを退避した");
                recovery_unusable = Some(RecoveryUnusable { moved_to, reason });
            }
            Inspection::Candidate(candidate) => {
                return Ok(OpenOutcome::RecoveryAvailable(PendingRecovery {
                    lock,
                    layout,
                    config,
                    dir,
                    candidate,
                }));
            }
        }
        let store = Self::open_saved(lock, layout, dir, config)?;
        Ok(OpenOutcome::Opened {
            store,
            recovery_unusable,
        })
    }

    /// 保存済みのプロジェクトを、新しい作業用の複製で開く（R2 の手順 3〜5）。
    fn open_saved(
        lock: ProjectLock,
        layout: ProjectLayout,
        dir: PathBuf,
        config: StoreConfig,
    ) -> Result<Self, StoreError> {
        let StoreConfig {
            clock,
            ids,
            migrations,
            ..
        } = config;
        let (project_id, migrated_from) = {
            let conn = open_connection(&layout.db)?;
            let has_meta: bool = conn
                .query_row(
                    "SELECT count(*) > 0 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
                    [],
                    |row| row.get(0),
                )
                .map_err(classify)?;
            if !has_meta {
                return Err(StoreError::NotAProject);
            }
            let project_id = meta_value(&conn, "project_id")?.ok_or(StoreError::NotAProject)?;
            // 版を確かめ、古ければ移行する（新しすぎる版は、何も書き換えずに拒否する）。
            let migrated_from = migrate(&conn, &layout.backup, migrations)?;
            (project_id, migrated_from)
        };
        // 保存の途中で落ちたときの一時ファイル（FR-024）
        let _ = std::fs::remove_file(layout.dir.join("project.db.saving"));

        let result = Self::start_session(Parts {
            lock,
            layout,
            dir: dir.clone(),
            project_id,
            migrations,
            migrated_from,
            clock,
            ids,
        });
        if result.is_err() {
            let _ = std::fs::remove_dir_all(&dir);
        }
        result
    }

    /// 作業用の複製と変更履歴を作り、セッションを始める。
    fn start_session(parts: Parts) -> Result<Self, StoreError> {
        let Parts {
            lock,
            layout,
            dir,
            project_id,
            migrations,
            migrated_from,
            clock,
            ids,
        } = parts;
        let conn = copy_working_copy(&layout.db, &dir)?;
        let (base_mtime_ms, base_size) = file_stamp(&layout.db);
        let session = SessionInfo {
            project_root: layout.folder.to_string_lossy().into_owned(),
            project_id: project_id.clone(),
            base_mtime_ms,
            base_size,
            opened_at: clock.now_ms(),
            last_change_at: None,
            app_version: env!("CARGO_PKG_VERSION").to_owned(),
            pid: std::process::id(),
        };
        let journal = Journal::create(&journal_path(&dir), &session)?;
        let settings_path = layout.dir.join("settings.json");
        let mut store = Self {
            conn,
            journal,
            lock,
            layout,
            recovery_dir: dir,
            project_id,
            migrations,
            migrated_from,
            clock,
            ids,
            undo: UndoStack::default(),
            hub: EventHub::default(),
            seq: 0,
            unsaved: 0,
            last_change_at: None,
            saving: false,
            pending_sync: Vec::new(),
            last_sync_skipped: 0,
            media_rules: MediaRules::default(),
            scan_options: ScanOptions::default(),
            scanning: false,
            settings: Settings::new(None, Some((settings_path, true))),
            state_subscribers: Vec::new(),
            staging: None,
            edit_lock: None,
        };
        store.refresh_scan_options();
        Ok(store)
    }

    pub fn project_id(&self) -> &str {
        &self.project_id
    }

    /// このアプリが扱う、プロジェクトデータベースの最新の版。
    pub fn schema_version(&self) -> u32 {
        latest_version(self.migrations)
    }

    /// 開くときに移行した場合、移行前の版。
    pub fn migrated_from(&self) -> Option<u32> {
        self.migrated_from
    }

    pub fn folder(&self) -> &Path {
        &self.layout.folder
    }

    /// 変更の差分の購読者を足す。コミットのあとに、適用ごとに 1 回呼ばれる。
    pub fn subscribe(&mut self, subscriber: Box<dyn Fn(&ChangeSet) + Send>) {
        self.hub.subscribe(subscriber);
    }

    /// コミットの直前に行の変更を受け取る差し込み口を足す。
    pub fn add_observer(&mut self, observer: Box<dyn ChangeObserver>) {
        self.hub.add_observer(observer);
    }

    /// 未保存の状態が変わるたびに呼ばれる購読者を足す。
    pub fn subscribe_state(&mut self, subscriber: Box<dyn Fn(&SaveState) + Send>) {
        self.state_subscribers.push(subscriber);
    }

    /// ラベルを使っているものの件数（削除の前に、付け替えか一緒に削除かを選ばせるため）。
    pub fn label_usage(&self, label_id: &str) -> Result<LabelUsage, StoreError> {
        label::usage(&self.conn, label_id)
    }

    // ---- 取り込みの作業場（012。`transfer::staging`） ----

    /// 編集の抑止。作業場があるあいだは、`Busy`（理由コード `import_in_progress`）。
    pub fn edit_lock(&self) -> Option<&EditLock> {
        self.edit_lock.as_ref()
    }

    fn ensure_unlocked(&self) -> Result<(), StoreError> {
        match &self.edit_lock {
            Some(_) => Err(StoreError::Busy {
                reason: IMPORT_IN_PROGRESS.to_owned(),
            }),
            None => Ok(()),
        }
    }

    /// 取り込みの作業場を作り、編集を止める。`owner` は拡張機能 ID（経路から決めたもの）。
    /// すでに作業場がある・保存中のときは `Busy`。戻り値は作業場の ID。
    pub fn begin_import(&mut self, owner: &str, label: &str) -> Result<String, StoreError> {
        self.begin_import_with_limit(owner, label, STAGING_COMMAND_LIMIT)
    }

    /// `begin_import`。溜められるコマンド数の上限を指定する（試験用）。
    pub fn begin_import_with_limit(
        &mut self,
        owner: &str,
        label: &str,
        limit: usize,
    ) -> Result<String, StoreError> {
        self.ensure_unlocked()?;
        if self.saving {
            return Err(StoreError::Busy {
                reason: "saving".to_owned(),
            });
        }
        let staging = ImportStaging::new(owner, label, limit);
        let session = staging.session.clone();
        self.staging = Some(staging);
        self.edit_lock = Some(EditLock {
            owner: owner.to_owned(),
        });
        Ok(session)
    }

    fn staging_mut(&mut self, stage: &str) -> Result<&mut ImportStaging, StoreError> {
        self.staging
            .as_mut()
            .filter(|s| s.session == stage)
            .ok_or_else(|| StoreError::NotFound(format!("取り込みの作業場がありません: {stage}")))
    }

    /// 作業場へコマンドを足す。合計の件数を返す。失敗した回の分は 1 件も入らない。
    pub fn append_import(
        &mut self,
        stage: &str,
        commands: Vec<Command>,
    ) -> Result<usize, StoreError> {
        self.staging_mut(stage)?.append(commands)
    }

    /// 溜めたコマンドを、1 つの `Transaction`（履歴 1 件）として確定する。
    /// 成否によらず、作業場は捨て、編集の抑止を外す。失敗したら DB は変わらない。
    pub fn commit_import(&mut self, stage: &str) -> Result<ChangeSet, StoreError> {
        self.staging_mut(stage)?.state = StagingState::Committing;
        let staging = self.staging.take();
        let Some(mut staging) = staging else {
            return Err(StoreError::NotFound(
                "取り込みの作業場がありません".to_owned(),
            ));
        };
        let result = if staging.commands.is_empty() {
            Ok(ChangeSet::from_ops(self.seq, Origin::Apply, &[], &|_| None))
        } else {
            let command = Command::Transaction {
                commands: std::mem::take(&mut staging.commands),
            };
            // 抑止は、確定のあいだも持ち主のもの。外すのは、結果が出てから。
            self.apply_inner(command, Some((&staging.label, &staging.owner)))
        };
        staging.state = if result.is_ok() {
            StagingState::Closed
        } else {
            StagingState::Aborted
        };
        self.edit_lock = None;
        result
    }

    /// 作業場を捨て、編集の抑止を外す。DB には何も書いていない。冪等（別の作業場の ID は無視する）。
    pub fn abort_import(&mut self, stage: &str) {
        if self.staging.as_ref().is_some_and(|s| s.session == stage) {
            self.staging = None;
            self.edit_lock = None;
        }
    }

    /// 書き出しの対象のアセット ID（読み取り専用。`missing` は除く）。
    pub fn resolve_scope(&self, scope: &TransferScope) -> Result<ResolvedScope, StoreError> {
        resolve_scope(&self.conn, scope)
    }

    /// 対象の範囲の、アノテーション種別ごとの件数（読み取り専用）。
    pub fn type_counts(&self, scope: &TransferScope) -> Result<Vec<TypeCount>, StoreError> {
        type_counts(&self.conn, scope)
    }

    /// 直前の `apply_command`（`SyncAssets`）が飛ばした行の数。
    pub fn last_sync_skipped(&self) -> u32 {
        self.last_sync_skipped
    }

    pub fn undo_state(&self) -> UndoState {
        self.undo.state()
    }

    /// 未保存の状態。
    pub fn save_state(&self) -> SaveState {
        SaveState::new(self.unsaved, self.last_change_at, self.saving)
    }

    fn notify_state(&self) {
        let state = self.save_state();
        for subscriber in &self.state_subscribers {
            subscriber(&state);
        }
    }

    /// プロジェクトデータを変更する唯一の入口（憲章 III）。
    /// 全体が適用されるか、まったく適用されないかのどちらか。
    /// 取り込みの作業場があるあいだは `Busy`（確定は `commit_import` の経路だけ）。
    pub fn apply_command(&mut self, command: Command) -> Result<ChangeSet, StoreError> {
        self.ensure_unlocked()?;
        self.apply_inner(command, None)
    }

    /// `apply_command` の本体。`meta` は変更履歴の `(label, source)` の上書き（取り込みの確定で使う）。
    fn apply_inner(
        &mut self,
        command: Command,
        meta: Option<(&str, &str)>,
    ) -> Result<ChangeSet, StoreError> {
        let now = self.clock.now_ms();
        let tx = self.conn.unchecked_transaction()?;
        let ops = {
            let mut ctx = Ctx::new(Recorder::new(&tx), now, self.ids.as_mut());
            run(&mut ctx, &command)?;
            self.last_sync_skipped = ctx.skipped;
            ctx.into_recorder().into_ops()
        };
        let undoable = command.undoable();
        let plain = matches!(command, Command::SetPluginData { .. });
        let origin = if undoable {
            Origin::Apply
        } else {
            Origin::Sync
        };
        self.hub.run_before_commit(&tx, origin, &ops)?;
        tx.commit()?;
        if plain {
            // 拡張機能専用の値: Undo にも差分の通知にも入れないが、未保存に数えて保存の対象にする。
            self.seq += 1;
            let entry = EntryMeta {
                label: command.name().to_owned(),
                source: command.source().unwrap_or("user").to_owned(),
                command_json: json_of(&command),
                inverse: Vec::new(),
            };
            self.append_journal(&entry, None);
            self.notify_state();
            return Ok(ChangeSet::from_ops(self.seq, Origin::Apply, &[], &|_| None));
        }
        let entry = EntryMeta {
            label: meta.map_or_else(|| command.name().to_owned(), |(l, _)| l.to_owned()),
            source: meta.map_or_else(
                || command.source().unwrap_or("user").to_owned(),
                |(_, s)| s.to_owned(),
            ),
            command_json: json_of(&command),
            // Undo に積まない操作は、元に戻す情報を持たない（working.db が正。research.md R12）
            inverse: if undoable { ops.clone() } else { Vec::new() },
        };
        Ok(self.finish(origin, ops, &entry))
    }

    /// 直前の操作を元に戻す。戻す操作が無ければ `None`。
    pub fn undo(&mut self) -> Result<Option<ChangeSet>, StoreError> {
        self.ensure_unlocked()?;
        let Some(entry) = self.undo.undo_top() else {
            return Ok(None);
        };
        let ops = entry.ops.clone();
        let tx = self.conn.unchecked_transaction()?;
        apply_undo(&tx, &ops)?;
        self.hub.run_before_commit(&tx, Origin::Undo, &ops)?;
        tx.commit()?;
        self.undo.commit_undo();
        let entry = EntryMeta {
            label: "undo".to_owned(),
            source: "user".to_owned(),
            command_json: "{\"kind\":\"undo\"}".to_owned(),
            inverse: inverted(&ops),
        };
        Ok(Some(self.finish(Origin::Undo, ops, &entry)))
    }

    /// 直前に戻した操作をやり直す。やり直す操作が無ければ `None`。
    pub fn redo(&mut self) -> Result<Option<ChangeSet>, StoreError> {
        self.ensure_unlocked()?;
        let Some(entry) = self.undo.redo_top() else {
            return Ok(None);
        };
        let ops = entry.ops.clone();
        let tx = self.conn.unchecked_transaction()?;
        apply_redo(&tx, &ops)?;
        self.hub.run_before_commit(&tx, Origin::Redo, &ops)?;
        tx.commit()?;
        self.undo.commit_redo();
        let entry = EntryMeta {
            label: "redo".to_owned(),
            source: "user".to_owned(),
            command_json: "{\"kind\":\"redo\"}".to_owned(),
            inverse: ops.clone(),
        };
        Ok(Some(self.finish(Origin::Redo, ops, &entry)))
    }

    /// コミット後の仕上げ: 通し番号・履歴・変更履歴（journal）・差分・通知。
    fn finish(&mut self, origin: Origin, ops: Vec<RowOp>, entry: &EntryMeta) -> ChangeSet {
        self.seq += 1;
        let conn = &self.conn;
        let lookup = |annotation_id: &str| -> Option<String> {
            conn.query_row(
                "SELECT asset_id FROM annotations WHERE id = ?1",
                [annotation_id],
                |row| row.get(0),
            )
            .ok()
        };
        let set = ChangeSet::from_ops(self.seq, origin, &ops, &lookup);
        if ops.is_empty() {
            return set;
        }
        if origin == Origin::Sync {
            // 走査・見張りの反映はプロジェクトの内部の扱い。Undo にも変更履歴にも未保存の件数にも入れず、
            // 保存済みのファイルへは、走査の結果の列だけを直接書く（利用者の未保存の編集は書かない）。
            self.pending_sync.extend(ops);
            self.flush_sync();
            self.hub.notify(&set);
            return set;
        }
        if origin == Origin::Apply {
            self.undo.push(UndoEntry { seq: self.seq, ops });
        }
        self.append_journal(entry, set.asset_ids.first().map(String::as_str));
        self.hub.notify(&set);
        self.notify_state();
        set
    }

    /// 溜めた走査の結果を `project.db` へ書く。保存中は、保存の仕上げまで待つ。
    /// 失敗しても編集は失われない（作業用の複製に入っており、次の機会にもう一度書く）。
    fn flush_sync(&mut self) {
        if self.saving || self.pending_sync.is_empty() {
            return;
        }
        let result = open_connection(&self.layout.db).and_then(|conn| {
            let tx = conn.unchecked_transaction()?;
            apply_changed_columns(&tx, &self.pending_sync)?;
            tx.commit()?;
            Ok(())
        });
        match result {
            Ok(()) => self.pending_sync.clear(),
            Err(error) => {
                tracing::warn!(%error, "走査の結果を project.db へ書けなかった。次の機会にもう一度書く");
            }
        }
    }

    /// 確定した操作を `journal.db` へ追記する。失敗しても、編集は失われない（`working.db` が正。R4）。
    fn append_journal(&mut self, entry: &EntryMeta, asset_id: Option<&str>) {
        let at = self.clock.now_ms();
        self.unsaved = self.unsaved.saturating_add(1);
        self.last_change_at = Some(at);
        let inverse_json = ops_to_json(&entry.inverse);
        let result = self.journal.append(&NewEntry {
            at,
            label: &entry.label,
            source: &entry.source,
            asset_id,
            command_json: &entry.command_json,
            inverse_json: &inverse_json,
        });
        if let Err(error) = result {
            tracing::warn!(%error, "変更履歴（journal）へ追記できなかった。編集は作業用の複製に入っている");
        }
    }

    // ---- 保存 ----

    /// 保存の準備。未保存の変更が無ければ `None`（何もせず成功）。保存中なら `already_saving`。
    pub fn begin_save(&mut self) -> Result<Option<SaveJob>, StoreError> {
        self.ensure_unlocked()?;
        if self.saving {
            return Err(StoreError::AlreadySaving);
        }
        if self.unsaved == 0 {
            return Ok(None);
        }
        let base_seq = self.journal.max_seq().unwrap_or_else(|error| {
            tracing::warn!(%error, "変更履歴の末尾を読めなかった");
            0
        });
        self.saving = true;
        self.notify_state();
        Ok(Some(SaveJob {
            working: working_path(&self.recovery_dir),
            temporary: self.layout.dir.join("project.db.saving"),
            target: self.layout.db.clone(),
            project_id: self.project_id.clone(),
            schema_version: self.schema_version(),
            base_seq,
            saved_count: self.unsaved,
        }))
    }

    /// 保存の仕上げ。保存した分の変更履歴を片付け、保存中の編集は未保存として残す。
    pub fn finish_save(&mut self, outcome: SaveOutcome) -> Result<SaveState, StoreError> {
        if let Err(error) =
            self.journal
                .finish_save(outcome.base_seq, outcome.mtime_ms, outcome.size)
        {
            tracing::warn!(%error, "保存後の変更履歴の片付けに失敗した");
        }
        self.unsaved = self.unsaved.saturating_sub(outcome.saved_count);
        if self.unsaved == 0 {
            self.last_change_at = None;
        }
        self.saving = false;
        self.flush_sync();
        self.notify_state();
        Ok(self.save_state())
    }

    /// 保存の実行が失敗・中断したとき、保存中の印を下ろす。編集は未保存のまま残る。
    pub fn abort_save(&mut self) {
        if self.saving {
            self.saving = false;
            self.flush_sync();
            self.notify_state();
        }
    }

    /// 準備・実行・仕上げを続けて行う。
    pub fn save(&mut self) -> Result<SaveState, StoreError> {
        let Some(job) = self.begin_save()? else {
            return Ok(self.save_state());
        };
        match job.run() {
            Ok(outcome) => self.finish_save(outcome),
            Err(error) => {
                self.abort_save();
                Err(error)
            }
        }
    }

    // ---- 閉じる ----

    /// 閉じて、ロックを解放する。未保存の変更があるときは、`action` で保存か破棄を指定する。
    /// 指定が無いときは、閉じずに `unsaved_changes` で失敗し、`CloseFailed` から `ProjectStore` を取り戻せる。
    // 失敗したときに、`ProjectStore` を返すのが目的なので、`Err` が大きいのは意図どおり。
    #[allow(clippy::result_large_err)]
    pub fn close(mut self, action: Option<CloseAction>) -> Result<(), CloseFailed> {
        if let Err(error) = self.ensure_unlocked() {
            return Err(CloseFailed { store: self, error });
        }
        if self.saving {
            return Err(CloseFailed {
                store: self,
                error: StoreError::AlreadySaving,
            });
        }
        if self.unsaved > 0 {
            match action {
                None => {
                    return Err(CloseFailed {
                        store: self,
                        error: StoreError::UnsavedChanges,
                    });
                }
                Some(CloseAction::Save) => {
                    if let Err(error) = self.save() {
                        return Err(CloseFailed { store: self, error });
                    }
                }
                Some(CloseAction::Discard) => {}
            }
        }
        self.flush_sync();
        let Self {
            conn,
            journal,
            lock,
            recovery_dir,
            ..
        } = self;
        if let Err((_, error)) = conn.close() {
            tracing::warn!(%error, "作業用の複製を閉じられなかった");
        }
        if let Err(error) = journal.close() {
            tracing::warn!(%error, "変更履歴を閉じられなかった");
        }
        if let Err(error) = std::fs::remove_dir_all(&recovery_dir) {
            tracing::warn!(%error, "作業用データを削除できなかった");
        }
        if let Err(error) = lock.release() {
            tracing::warn!(%error, "ロックを解放できなかった");
        }
        Ok(())
    }
}

/// 変更履歴に書く、1 件分の情報。
struct EntryMeta {
    label: String,
    source: String,
    command_json: String,
    /// `working.db` への順方向の変更。
    inverse: Vec<RowOp>,
}

/// 前回の作業用データが残っているときの、復元の候補。ロックを保持し、選ぶまで何も変えない。
/// 選ばずに `drop` しても、何も変わらない。
pub struct PendingRecovery {
    lock: ProjectLock,
    layout: ProjectLayout,
    config: StoreConfig,
    dir: PathBuf,
    candidate: RecoveryCandidate,
}

impl std::fmt::Debug for PendingRecovery {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PendingRecovery")
            .field("folder", &self.layout.folder)
            .field("candidate", &self.candidate)
            .finish_non_exhaustive()
    }
}

impl PendingRecovery {
    pub fn candidate(&self) -> &RecoveryCandidate {
        &self.candidate
    }

    /// 作業用の複製をそのまま使って、未保存のまま再開する。Undo の履歴は変更履歴から作り直す（最大 500 件）。
    pub fn restore(self) -> Result<ProjectStore, StoreError> {
        let Self {
            lock,
            layout,
            config,
            dir,
            ..
        } = self;
        let StoreConfig {
            clock,
            ids,
            migrations,
            ..
        } = config;
        // 保存の途中で落ちたときの一時ファイル（FR-024）
        let _ = std::fs::remove_file(layout.dir.join("project.db.saving"));
        let conn = open_wal_connection(&working_path(&dir))?;
        let project_id = meta_value(&conn, "project_id")?.ok_or(StoreError::NotAProject)?;
        let migrated_from = migrate(&conn, &dir.join("working.db.bak"), migrations)?;

        let journal = Journal::open(&journal_path(&dir))?;
        journal.restart_session(clock.now_ms(), std::process::id())?;
        let session = journal.session()?;
        let mut undo = UndoStack::default();
        let mut seq = 0;
        // 記録の中身が古い構造を指すので、移行したときは、履歴を空にする（FR-022）
        if migrated_from.is_none() {
            let mut rebuilt: Vec<Vec<RowOp>> = Vec::new();
            for entry in journal.recent_undoable(UNDO_LIMIT)? {
                match ops_from_json(&entry.inverse_json) {
                    Ok(ops) => rebuilt.push(ops),
                    Err(unreadable) => {
                        tracing::warn!(seq = entry.seq, reason = %unreadable.0, "読めない記録で Undo の再構築を止める");
                        break;
                    }
                }
            }
            for ops in rebuilt.into_iter().rev() {
                seq += 1;
                undo.push(UndoEntry { seq, ops });
            }
        }
        let unsaved = journal.entry_count()?;
        let settings_path = layout.dir.join("settings.json");
        let mut store = ProjectStore {
            conn,
            journal,
            lock,
            layout,
            recovery_dir: dir,
            project_id,
            migrations,
            migrated_from,
            clock,
            ids,
            undo,
            hub: EventHub::default(),
            seq,
            unsaved,
            last_change_at: session.last_change_at,
            saving: false,
            pending_sync: Vec::new(),
            last_sync_skipped: 0,
            media_rules: MediaRules::default(),
            scan_options: ScanOptions::default(),
            scanning: false,
            settings: Settings::new(None, Some((settings_path, true))),
            state_subscribers: Vec::new(),
            staging: None,
            edit_lock: None,
        };
        store.refresh_scan_options();
        Ok(store)
    }

    /// 作業用データを破棄して、保存済みのプロジェクトを通常に開く。
    pub fn discard(self) -> Result<ProjectStore, StoreError> {
        let Self {
            lock,
            layout,
            config,
            dir,
            ..
        } = self;
        std::fs::remove_dir_all(&dir)?;
        ProjectStore::open_saved(lock, layout, dir, config)
    }
}

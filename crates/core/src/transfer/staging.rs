//! 取り込みの作業場（`ImportStaging`。`specs/012-import-export/data-model.md`）。
//!
//! 取り込みのコマンドをメモリに溜め、確定のときに 1 つの `Transaction` として、既存の適用の経路
//! （`ProjectStore::apply_command` と同じ処理）で適用する。確定まで DB にも journal にも触れないので、
//! 失敗・中止・異常終了のどれでも、取り込み前の状態が残る。

use std::sync::atomic::{AtomicU64, Ordering};

use crate::command::Command;
use crate::error::StoreError;

/// 1 回の取り込みで溜められるコマンド数。
pub const STAGING_COMMAND_LIMIT: usize = 1_000_000;
/// 1 回の `append` で足せるコマンド数。
pub const APPEND_COMMAND_LIMIT: usize = 5_000;
/// 1 回の `append` で足せる大きさ（JSON にしたバイト数の合計）。
pub const APPEND_BYTES_LIMIT: usize = 8 * 1024 * 1024;

/// 1 件のコマンドの大きさ（JSON にしたバイト数）の上限。超えた 1 件があると、その回の分は 1 件も足さない。
pub const COMMAND_BYTES_LIMIT: usize = 1024 * 1024;

/// 作業場の状態。`Open` → `Committing` → `Closed`（または `Aborted`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StagingState {
    Open,
    Committing,
    Closed,
    Aborted,
}

/// 取り込みの作業場。同時に 1 つ。
#[derive(Debug)]
pub struct ImportStaging {
    /// 作業場の ID。
    pub session: String,
    /// 持ち主の拡張機能 ID（経路から決まる。自己申告は信用しない）。
    pub owner: String,
    /// Undo の表示名。
    pub label: String,
    /// 溜めたコマンド（作成系のみ。ID は呼び出し側が決めたもの）。
    pub commands: Vec<Command>,
    /// 溜められるコマンド数の上限。
    pub limit: usize,
    pub state: StagingState,
}

impl ImportStaging {
    pub fn new(owner: &str, label: &str, limit: usize) -> Self {
        static COUNTER: AtomicU64 = AtomicU64::new(1);
        Self {
            session: format!("stage-{}", COUNTER.fetch_add(1, Ordering::Relaxed)),
            owner: owner.to_owned(),
            label: label.to_owned(),
            commands: Vec::new(),
            limit,
            state: StagingState::Open,
        }
    }

    /// コマンドを足す。1 件でも許されないものがあれば、その回の分は 1 件も足さない。
    /// 戻り値は、溜まった合計。
    pub fn append(&mut self, commands: Vec<Command>) -> Result<usize, StoreError> {
        if self.state != StagingState::Open {
            return Err(StoreError::NotFound("作業場は閉じています".to_owned()));
        }
        if commands.len() > APPEND_COMMAND_LIMIT {
            return Err(StoreError::SizeLimit(format!(
                "1 回に足せるのは {APPEND_COMMAND_LIMIT} コマンドまで"
            )));
        }
        let mut bytes = 0usize;
        for command in &commands {
            check_allowed(command)?;
            let size = serde_json::to_vec(command).map_or(usize::MAX, |v| v.len());
            if size > COMMAND_BYTES_LIMIT {
                return Err(StoreError::SizeLimit(format!(
                    "1 コマンドの大きさは {} MiB までです: {}",
                    COMMAND_BYTES_LIMIT / (1024 * 1024),
                    command.name()
                )));
            }
            bytes = bytes.saturating_add(size);
        }
        if bytes > APPEND_BYTES_LIMIT {
            return Err(StoreError::SizeLimit(format!(
                "1 回に足せるのは {} MiB まで",
                APPEND_BYTES_LIMIT / (1024 * 1024)
            )));
        }
        if self.commands.len().saturating_add(commands.len()) > self.limit {
            return Err(StoreError::StagingLimit { limit: self.limit });
        }
        self.commands.extend(commands);
        Ok(self.commands.len())
    }
}

/// 取り込みで許すコマンドか。許さないものは `InvalidCommand`。
///
/// `contracts/ipc-additions.md` の 4 の一覧だけを許す（作成・設定系）。`Transaction` は入れ子にしない
/// （作業場が 1 つの `Transaction` を作る）。`update_*`・`delete_*` などの、一覧にないものは許さない。
fn check_allowed(command: &Command) -> Result<(), StoreError> {
    let allowed = matches!(
        command,
        Command::CreateAnnotation { .. }
            | Command::CreateRelation { .. }
            | Command::CreateGroup { .. }
            | Command::AddGroupMembers { .. }
            | Command::SetAssetStatus { .. }
            | Command::SetItemStatus { .. }
            | Command::SetAssetAttributes { .. }
            | Command::SetItemAttributes { .. }
            | Command::SetAssetNote { .. }
            | Command::CreateLabel { .. }
            | Command::SetAttributeSchema { .. }
    );
    if allowed {
        return Ok(());
    }
    let reason = if matches!(command, Command::Transaction { .. }) {
        "transaction は入れ子にできません（作業場が 1 つにまとめます）"
    } else {
        "取り込みでは使えないコマンドです"
    };
    Err(StoreError::InvalidCommand(format!(
        "{reason}: {}",
        command.name()
    )))
}

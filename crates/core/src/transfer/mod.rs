//! 書き出し・取り込みの枠組みのコア側（012）。
//!
//! 媒体にも形式にも依存しない（憲章 I）。種別の ID・形式名は不透明な文字列として扱う。
//! - `staging`: 取り込みの作業場（メモリのみ。確定まで DB にも journal にも書かない）
//! - `scope`: 書き出しの対象の解決と、種別ごとの件数（読み取り専用）

pub mod scope;
pub mod staging;

pub use scope::{AssetScope, ResolvedScope, TransferScope, TypeCount, resolve_scope, type_counts};
pub use staging::{ImportStaging, StagingState};

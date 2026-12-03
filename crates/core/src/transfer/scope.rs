//! 書き出しの対象の解決（`resolve_scope`）と、種別ごとの件数（`type_counts`）。
//!
//! 読み取り専用。DB を変えず、編集を止めない。`missing`（リンク切れ）のアセットは含めない。
//! アノテーションの種別 ID は不透明な文字列として扱う（憲章 I）。

use rusqlite::{Connection, ToSql};
use serde::{Deserialize, Serialize};

use crate::db::classify;
use crate::error::StoreError;

/// 1 回の書き出しで渡せるアセット ID の件数。
pub const TRANSFER_ID_LIMIT: usize = 100_000;

/// 対象のアセット。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum AssetScope {
    /// すべて。
    All,
    /// 完了のみ（`status = 'done'`）。
    Done,
    /// 選んだアセットの ID。
    Selected(Vec<String>),
}

/// 書き出しの対象。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TransferScope {
    pub assets: AssetScope,
    /// `None` はすべて。ID の列なら、そのラベルのアノテーションだけ（アセットは、1 件以上持つもの）。
    pub label_ids: Option<Vec<String>>,
}

/// `resolve_scope` の結果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct ResolvedScope {
    pub asset_ids: Vec<String>,
    /// 10 万件を超えたとき true（先頭の 10 万件だけを返す）。
    pub truncated: bool,
}

/// 種別ごとの件数。0 件の種別は返さない。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub struct TypeCount {
    /// アノテーション種別の ID（不透明な文字列）。
    pub r#type: String,
    #[cfg_attr(feature = "specta", specta(type = f64))]
    pub count: u64,
}

/// アセットの条件（`a` は assets の別名）。値は、順に束縛する。
fn asset_filter(scope: &TransferScope) -> Result<(String, Vec<String>), StoreError> {
    let mut sql = "a.missing = 0".to_owned();
    let mut params = Vec::new();
    match &scope.assets {
        AssetScope::All => {}
        AssetScope::Done => sql.push_str(" AND a.status = 'done'"),
        AssetScope::Selected(ids) => {
            sql.push_str(" AND a.id IN (SELECT value FROM json_each(?))");
            params.push(
                serde_json::to_string(ids)
                    .map_err(|e| StoreError::InvalidCommand(e.to_string()))?,
            );
        }
    }
    Ok((sql, params))
}

/// ラベルの条件（アノテーションの別名 `n`）。
fn label_filter(scope: &TransferScope) -> Result<Option<String>, StoreError> {
    scope
        .label_ids
        .as_ref()
        .map(|ids| {
            serde_json::to_string(ids).map_err(|e| StoreError::InvalidCommand(e.to_string()))
        })
        .transpose()
}

/// 対象を、アセット ID の列にする。`missing` は除く。
pub fn resolve_scope(
    conn: &Connection,
    scope: &TransferScope,
) -> Result<ResolvedScope, StoreError> {
    let (mut sql, mut params) = {
        let (filter, params) = asset_filter(scope)?;
        (format!("SELECT a.id FROM assets a WHERE {filter}"), params)
    };
    if let Some(labels) = label_filter(scope)? {
        sql.push_str(
            " AND EXISTS (SELECT 1 FROM annotations n WHERE n.asset_id = a.id \
             AND n.label_id IN (SELECT value FROM json_each(?)))",
        );
        params.push(labels);
    }
    sql.push_str(" ORDER BY a.rel_path, a.id LIMIT ?");
    let limit = i64::try_from(TRANSFER_ID_LIMIT + 1).unwrap_or(i64::MAX);
    let mut bound: Vec<&dyn ToSql> = params.iter().map(|p| p as &dyn ToSql).collect();
    bound.push(&limit);
    let mut stmt = conn.prepare(&sql).map_err(classify)?;
    let mut asset_ids = stmt
        .query_map(bound.as_slice(), |row| row.get::<_, String>(0))
        .map_err(classify)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(classify)?;
    let truncated = asset_ids.len() > TRANSFER_ID_LIMIT;
    asset_ids.truncate(TRANSFER_ID_LIMIT);
    Ok(ResolvedScope {
        asset_ids,
        truncated,
    })
}

/// 対象の範囲の、アノテーション種別ごとの件数（種別の ID 順。0 件は返さない）。
pub fn type_counts(conn: &Connection, scope: &TransferScope) -> Result<Vec<TypeCount>, StoreError> {
    let (filter, mut params) = asset_filter(scope)?;
    let mut sql = format!(
        "SELECT n.type, count(*) FROM annotations n JOIN assets a ON a.id = n.asset_id WHERE {filter}"
    );
    if let Some(labels) = label_filter(scope)? {
        sql.push_str(" AND n.label_id IN (SELECT value FROM json_each(?))");
        params.push(labels);
    }
    sql.push_str(" GROUP BY n.type ORDER BY n.type");
    let bound: Vec<&dyn ToSql> = params.iter().map(|p| p as &dyn ToSql).collect();
    let mut stmt = conn.prepare(&sql).map_err(classify)?;
    stmt.query_map(bound.as_slice(), |row| {
        Ok(TypeCount {
            r#type: row.get(0)?,
            count: row.get::<_, i64>(1)?.try_into().unwrap_or(0),
        })
    })
    .map_err(classify)?
    .collect::<Result<Vec<_>, _>>()
    .map_err(classify)
}

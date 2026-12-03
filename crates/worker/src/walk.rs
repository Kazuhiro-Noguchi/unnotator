//! JSON の走査: 要求の `$asset` の展開と、結果の `$blob` の置き換え（research R9）。
//!
//! 走査は、深さ `MAX_JSON_DEPTH`・節の数 `MAX_JSON_NODES` で止める（信頼しない入力）。
//! `$asset` は、キーが `$asset`（と任意の `itemKey`）だけのオブジェクトだけを展開する。
//! `$base64`・そのほかの `$` で始まるキーは、触らずに通す（拡張機能の自由）。

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value, json};

use crate::error::WorkerError;
use crate::host_bridge::BridgeError;
use crate::limits::{MAX_JSON_DEPTH, MAX_JSON_NODES};
use crate::message::{AssetRef, GetAssetParams};

type ObjectHook<'a> = dyn FnMut(&Map<String, Value>) -> Result<Option<Value>, WorkerError> + 'a;

/// `on_object` が `Some` を返したオブジェクトは、その値に置き換えて、中へは入らない。
fn rewrite(
    value: Value,
    depth: usize,
    nodes: &mut usize,
    on_object: &mut ObjectHook<'_>,
    limit: &dyn Fn(&'static str) -> WorkerError,
) -> Result<Value, WorkerError> {
    *nodes += 1;
    if *nodes > MAX_JSON_NODES {
        return Err(limit("too_many_nodes"));
    }
    if depth > MAX_JSON_DEPTH {
        return Err(limit("too_deep"));
    }
    match value {
        Value::Object(map) => {
            if let Some(replacement) = on_object(&map)? {
                return Ok(replacement);
            }
            let mut out = Map::with_capacity(map.len());
            for (key, child) in map {
                out.insert(key, rewrite(child, depth + 1, nodes, on_object, limit)?);
            }
            Ok(Value::Object(out))
        }
        Value::Array(items) => items
            .into_iter()
            .map(|child| rewrite(child, depth + 1, nodes, on_object, limit))
            .collect::<Result<Vec<_>, _>>()
            .map(Value::Array),
        other => Ok(other),
    }
}

/// 要求の `params` の `$asset` を、アセットの情報（`AssetRef`）に展開する。
/// 同じ（ID, `itemKey`）は 1 回だけ問い合わせる。存在しない ID は、まとめて報告する（`data.missing`）。
/// 権限の拒否・内部のエラーは、最初のもので止まる。
pub fn expand_assets(
    params: Value,
    resolve: &mut dyn FnMut(&GetAssetParams) -> Result<AssetRef, BridgeError>,
) -> Result<Value, WorkerError> {
    let mut cache: HashMap<(String, Option<String>), Value> = HashMap::new();
    let mut missing: Vec<String> = Vec::new();
    let mut seen_missing: HashSet<String> = HashSet::new();
    let mut nodes = 0usize;
    let limit = |reason: &'static str| {
        WorkerError::invalid_params(
            "params が大きすぎるか、深すぎます",
            Some(json!({"reason": reason})),
        )
    };
    let mut on_object = |map: &Map<String, Value>| -> Result<Option<Value>, WorkerError> {
        let is_placeholder = map.contains_key("$asset") && map.keys().all(|k| k == "$asset" || k == "itemKey");
        if !is_placeholder {
            return Ok(None);
        }
        let id = map["$asset"]
            .as_str()
            .ok_or_else(|| WorkerError::invalid_params("$asset は文字列でなければなりません", None))?
            .to_owned();
        let item_key = match map.get("itemKey") {
            None => None,
            Some(Value::String(key)) => Some(key.clone()),
            Some(_) => return Err(WorkerError::invalid_params("itemKey は文字列でなければなりません", None)),
        };
        let key = (id.clone(), item_key.clone());
        if let Some(hit) = cache.get(&key) {
            return Ok(Some(hit.clone()));
        }
        let asked = GetAssetParams { id: id.clone(), item_key };
        match resolve(&asked) {
            Ok(asset) => {
                let value = serde_json::to_value(asset).map_err(|e| WorkerError::internal(e.to_string()))?;
                cache.insert(key, value.clone());
                Ok(Some(value))
            }
            Err(BridgeError::NotFound(_)) => {
                if seen_missing.insert(id.clone()) {
                    missing.push(id);
                }
                Ok(Some(Value::Null))
            }
            Err(other) => Err(WorkerError::from(other)),
        }
    };
    let out = rewrite(params, 0, &mut nodes, &mut on_object, &limit)?;
    if missing.is_empty() {
        Ok(out)
    } else {
        Err(WorkerError::invalid_params(
            "存在しないアセットがあります",
            Some(json!({"reason": "not_found", "missing": missing})),
        ))
    }
}

/// ワーカーの結果の `$blob`（置き場の中のファイルの名前）を、`register` が発行した ID に置き換える。
/// `dtype`・`shape`・`mimeType` など、ほかのキーは、そのまま残す（コアは意味を読まない）。
pub fn replace_blobs(
    result: Value,
    register: &mut dyn FnMut(&str) -> Result<String, WorkerError>,
) -> Result<Value, WorkerError> {
    let mut nodes = 0usize;
    let limit = |reason: &'static str| {
        WorkerError::internal(format!("結果が大きすぎるか、深すぎます ({reason})"))
    };
    let mut on_object = |map: &Map<String, Value>| -> Result<Option<Value>, WorkerError> {
        let Some(name) = map.get("$blob") else {
            return Ok(None);
        };
        let name = name
            .as_str()
            .ok_or_else(|| WorkerError::internal("$blob は文字列でなければなりません"))?;
        let id = register(name)?;
        let mut replaced = map.clone();
        replaced.insert("$blob".to_owned(), Value::String(id));
        Ok(Some(Value::Object(replaced)))
    };
    rewrite(result, 0, &mut nodes, &mut on_object, &limit)
}

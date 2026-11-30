//! `$asset` の展開と `$blob` の置き換え（JSON の走査）の試験。T046（先に書く）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::cell::RefCell;

use serde_json::{Map, Value, json};
use unnotator_worker::error::{INTERNAL_ERROR, INVALID_PARAMS, PERMISSION_DENIED};
use unnotator_worker::host_bridge::BridgeError;
use unnotator_worker::limits::{MAX_JSON_DEPTH, MAX_JSON_NODES};
use unnotator_worker::message::{AssetRef, GetAssetParams};
use unnotator_worker::walk::{expand_assets, replace_blobs};

fn asset(id: &str, item_key: Option<&str>) -> AssetRef {
    AssetRef {
        id: id.to_owned(),
        path: format!("/p/{id}.jpg"),
        media_type: Some("com.example.image/image".to_owned()),
        file_size: 3,
        mtime_ms: 1_700_000_000_000,
        metadata: Map::new(),
        item_key: item_key.map(str::to_owned),
    }
}

type Calls = RefCell<Vec<(String, Option<String>)>>;

fn resolver<'a>(
    calls: &'a Calls,
    known: &'a [&'a str],
) -> impl FnMut(&GetAssetParams) -> Result<AssetRef, BridgeError> + 'a {
    move |params| {
        calls.borrow_mut().push((params.id.clone(), params.item_key.clone()));
        if known.contains(&params.id.as_str()) {
            Ok(asset(&params.id, params.item_key.as_deref()))
        } else {
            Err(BridgeError::NotFound(params.id.clone()))
        }
    }
}

// ---------- $asset ----------

#[test]
fn placeholders_are_expanded_to_asset_refs_anywhere_in_the_params() {
    let calls = Calls::default();
    let params = json!({
        "asset": {"$asset": "a1"},
        "list": [{"$asset": "a2", "itemKey": "page-3"}, 5, "text"],
        "nested": {"deep": {"x": {"$asset": "a1"}}},
        "threshold": 0.5
    });
    let out = expand_assets(params, &mut resolver(&calls, &["a1", "a2"])).unwrap();
    assert_eq!(out["asset"]["path"], "/p/a1.jpg");
    assert_eq!(out["asset"]["mediaType"], "com.example.image/image");
    assert_eq!(out["list"][0]["id"], "a2");
    assert_eq!(out["list"][0]["itemKey"], "page-3");
    assert_eq!(out["list"][1], 5);
    assert_eq!(out["nested"]["deep"]["x"]["id"], "a1");
    assert_eq!(out["threshold"], 0.5);
    // 同じ（ID, itemKey）は 1 回だけ問い合わせる
    let calls = calls.borrow();
    assert_eq!(calls.iter().filter(|(id, k)| id == "a1" && k.is_none()).count(), 1);
    assert_eq!(calls.len(), 2);
}

#[test]
fn only_objects_with_exactly_the_placeholder_keys_are_expanded() {
    let calls = Calls::default();
    let params = json!({
        "keep1": {"$asset": "a1", "extra": 1},
        "keep2": {"asset": "a1"},
        "keep3": "$asset",
        "keep4": {"$other": "a1"},
        "keep5": {"$blob": "x"},
        "keep6": {"$base64": "AAAA"}
    });
    let out = expand_assets(params.clone(), &mut resolver(&calls, &["a1"])).unwrap();
    assert_eq!(out, params, "厳密に一致するものだけ。ほかの `$` のキーは素通し");
    assert!(calls.borrow().is_empty());
}

#[test]
fn a_placeholder_with_a_non_string_id_is_invalid_params() {
    let calls = Calls::default();
    for bad in [json!({"$asset": 5}), json!({"$asset": null}), json!({"$asset": "a", "itemKey": 3})] {
        let error = expand_assets(json!({"x": bad}), &mut resolver(&calls, &["a"])).unwrap_err();
        assert_eq!(error.code, INVALID_PARAMS);
    }
}

#[test]
fn missing_assets_are_reported_together() {
    let calls = Calls::default();
    let params = json!([{"$asset": "a1"}, {"$asset": "nope1"}, {"$asset": "nope2"}, {"$asset": "nope1"}]);
    let error = expand_assets(params, &mut resolver(&calls, &["a1"])).unwrap_err();
    assert_eq!(error.code, INVALID_PARAMS);
    let mut missing: Vec<String> = serde_json::from_value(error.data.unwrap()["missing"].clone()).unwrap();
    missing.sort();
    assert_eq!(missing, ["nope1", "nope2"]);
}

#[test]
fn a_permission_failure_wins_and_stops_the_expansion() {
    let params = json!([{"$asset": "a1"}, {"$asset": "a2"}]);
    let mut seen = 0;
    let error = expand_assets(params, &mut |_: &GetAssetParams| {
        seen += 1;
        Err(BridgeError::PermissionDenied("project.read".into()))
    })
    .unwrap_err();
    assert_eq!(error.code, PERMISSION_DENIED);
    assert_eq!(seen, 1, "最初の拒否で止まる");
}

#[test]
fn internal_errors_from_the_resolver_are_internal_errors() {
    let params = json!({"$asset": "a1"});
    let error = expand_assets(params, &mut |_: &GetAssetParams| Err(BridgeError::Internal("db".into()))).unwrap_err();
    assert_eq!(error.code, INTERNAL_ERROR);
}

#[test]
fn params_without_placeholders_pass_through_untouched() {
    let calls = Calls::default();
    for params in [json!(null), json!(5), json!("s"), json!([]), json!({}), json!({"a": [1, {"b": 2}]})] {
        assert_eq!(expand_assets(params.clone(), &mut resolver(&calls, &[])).unwrap(), params);
    }
}

fn nested(depth: usize) -> Value {
    let mut value = json!({"$asset": "a1"});
    for _ in 0..depth {
        value = json!({ "n": value });
    }
    value
}

#[test]
fn depth_and_node_limits_are_enforced() {
    let calls = Calls::default();
    // 深さの上限ちょうどは通り、超えたら拒否される
    assert!(expand_assets(nested(MAX_JSON_DEPTH - 2), &mut resolver(&calls, &["a1"])).is_ok());
    let error = expand_assets(nested(MAX_JSON_DEPTH + 5), &mut resolver(&calls, &["a1"])).unwrap_err();
    assert_eq!(error.code, INVALID_PARAMS);
    assert_eq!(error.data.unwrap()["reason"], "too_deep");
    // 節の数
    let wide = Value::Array(vec![json!(0); MAX_JSON_NODES + 10]);
    let error = expand_assets(wide, &mut resolver(&calls, &[])).unwrap_err();
    assert_eq!(error.code, INVALID_PARAMS);
    assert_eq!(error.data.unwrap()["reason"], "too_many_nodes");
}

// ---------- $blob ----------

fn register_ok(seen: &RefCell<Vec<String>>) -> impl FnMut(&str) -> Result<String, unnotator_worker::error::WorkerError> + '_ {
    move |name: &str| {
        seen.borrow_mut().push(name.to_owned());
        Ok(format!("blob_{}", seen.borrow().len()))
    }
}

#[test]
fn blob_refs_in_results_are_replaced_with_issued_ids_and_keep_their_other_fields() {
    let seen = RefCell::new(Vec::new());
    let result = json!({
        "boxes": [{"x": 1}],
        "mask": {"$blob": "blob_9f2c", "dtype": "uint8", "shape": [1080, 1920], "mimeType": "application/x-raw"},
        "inline": {"$base64": "AAAA", "dtype": "uint8"},
        "other": {"$thing": 1}
    });
    let out = replace_blobs(result, &mut register_ok(&seen)).unwrap();
    assert_eq!(out["mask"], json!({"$blob": "blob_1", "dtype": "uint8", "shape": [1080, 1920], "mimeType": "application/x-raw"}));
    assert_eq!(out["inline"], json!({"$base64": "AAAA", "dtype": "uint8"}), "$base64 は素通し");
    assert_eq!(out["other"], json!({"$thing": 1}));
    assert_eq!(out["boxes"], json!([{"x": 1}]));
    assert_eq!(*seen.borrow(), ["blob_9f2c"]);
}

#[test]
fn blob_refs_with_a_non_string_name_or_a_failing_registration_fail_the_result() {
    let seen = RefCell::new(Vec::new());
    let error = replace_blobs(json!({"m": {"$blob": 5}}), &mut register_ok(&seen)).unwrap_err();
    assert_eq!(error.code, INTERNAL_ERROR);
    let error = replace_blobs(json!({"m": {"$blob": "x"}}), &mut |_: &str| {
        Err(unnotator_worker::error::WorkerError::internal("too large"))
    })
    .unwrap_err();
    assert_eq!(error.code, INTERNAL_ERROR);
}

#[test]
fn result_walks_obey_the_same_limits() {
    let seen = RefCell::new(Vec::new());
    let error = replace_blobs(nested(MAX_JSON_DEPTH + 5), &mut register_ok(&seen)).unwrap_err();
    assert_eq!(error.code, INTERNAL_ERROR, "結果の走査の上限超えは、内部のエラー");
}

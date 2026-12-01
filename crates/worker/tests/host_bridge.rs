//! `host/*` の周りの試験。T016（先に書く）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod helpers;

use std::sync::Arc;

use helpers::fake_bridge::FakeBridge;
use serde_json::{Value, json};
use unnotator_core::clock::ManualClock;
use unnotator_worker::error::{INTERNAL_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND, PERMISSION_DENIED};
use unnotator_worker::host_bridge::{BridgeError, HostGuard, dispatch_host};
use unnotator_worker::limits::{HOST_CALLS_PER_SEC, HOST_RESPONSE_BYTES};

const EXT: &str = "com.example.det";

fn guard() -> (HostGuard, Arc<ManualClock>) {
    let clock = Arc::new(ManualClock::new(0));
    (HostGuard::new(clock.clone()), clock)
}

fn call(bridge: &FakeBridge, guard: &HostGuard, method: &str, params: Value) -> Result<Value, i64> {
    dispatch_host(bridge, guard, EXT, method, Some(params)).map_err(|e| e.code)
}

#[test]
fn unknown_and_write_like_methods_are_method_not_found() {
    let bridge = FakeBridge::allowing(&["assets.read", "annotations.read", "labels.read"]);
    let (guard, _) = guard();
    for method in [
        "host/applyCommand",
        "host/writeAnnotation",
        "host/setAssetNote",
        "host/",
        "getAsset",
        "$/progress",
        "initialize",
        "",
    ] {
        assert_eq!(call(&bridge, &guard, method, json!({})), Err(METHOD_NOT_FOUND), "{method:?}");
    }
    assert_eq!(bridge.call_count(), 0, "橋には何も届かない");
}

#[test]
fn each_method_needs_its_permission() {
    let (guard, _) = guard();
    let cases = [
        ("host/getAsset", json!({"id": "a1"}), "assets.read"),
        ("host/queryAnnotations", json!({}), "annotations.read"),
        ("host/listLabels", json!({}), "labels.read"),
    ];
    for (method, params, permission) in cases {
        // その権限だけが無い
        let others: Vec<&str> = ["assets.read", "annotations.read", "labels.read"]
            .into_iter()
            .filter(|p| *p != permission)
            .collect();
        let bridge = FakeBridge::allowing(&others).with_asset("a1", "/p/a.jpg");
        assert_eq!(call(&bridge, &guard, method, params.clone()), Err(PERMISSION_DENIED), "{method}");
        // その権限があれば通る
        let bridge = FakeBridge::allowing(&[permission]).with_asset("a1", "/p/a.jpg");
        assert!(call(&bridge, &guard, method, params).is_ok(), "{method}");
    }
}

#[test]
fn the_bridge_gets_the_spawning_extension_id_not_one_from_the_message() {
    let bridge = FakeBridge::allowing(&["assets.read"]).with_asset("a1", "/p/a.jpg");
    let (guard, _) = guard();
    let params = json!({"id": "a1", "extensionId": "com.evil", "extension": {"id": "com.evil"}});
    call(&bridge, &guard, "host/getAsset", params).unwrap();
    let calls = bridge.calls.lock().unwrap();
    assert_eq!(calls.as_slice(), [(EXT.to_owned(), "host/getAsset".to_owned())]);
}

#[test]
fn get_asset_returns_the_asset_ref_shape() {
    let bridge = FakeBridge::allowing(&["assets.read"]).with_asset("a1", "/p/a.jpg");
    let (guard, _) = guard();
    let value = call(&bridge, &guard, "host/getAsset", json!({"id": "a1"})).unwrap();
    assert_eq!(value["id"], "a1");
    assert_eq!(value["path"], "/p/a.jpg");
    assert_eq!(value["fileSize"], 3);
}

#[test]
fn bad_params_are_invalid_params() {
    let bridge = FakeBridge::allowing(&["assets.read", "annotations.read"]);
    let (guard, _) = guard();
    assert_eq!(call(&bridge, &guard, "host/getAsset", json!({})), Err(INVALID_PARAMS));
    assert_eq!(call(&bridge, &guard, "host/getAsset", json!({"id": 5})), Err(INVALID_PARAMS));
    assert_eq!(
        call(&bridge, &guard, "host/queryAnnotations", json!({"limit": "x"})),
        Err(INVALID_PARAMS)
    );
    assert_eq!(
        dispatch_host(&bridge, &guard, EXT, "host/getAsset", None).map_err(|e| e.code),
        Err(INVALID_PARAMS)
    );
}

#[test]
fn query_annotations_limit_defaults_to_100_and_is_capped_at_1000() {
    let bridge = FakeBridge::allowing(&["annotations.read"]);
    let (guard, _) = guard();
    let seen = |bridge: &FakeBridge| bridge.last_query.lock().unwrap().clone().unwrap().limit;
    call(&bridge, &guard, "host/queryAnnotations", json!({})).unwrap();
    assert_eq!(seen(&bridge), Some(100));
    call(&bridge, &guard, "host/queryAnnotations", json!({"limit": 5})).unwrap();
    assert_eq!(seen(&bridge), Some(5));
    call(&bridge, &guard, "host/queryAnnotations", json!({"limit": 5000})).unwrap();
    assert_eq!(seen(&bridge), Some(1000));
}

#[test]
fn not_found_and_no_project_are_invalid_params_with_a_reason() {
    let (guard, _) = guard();
    let bridge = FakeBridge::allowing(&["assets.read"]);
    let err = dispatch_host(&bridge, &guard, EXT, "host/getAsset", Some(json!({"id": "nope"}))).unwrap_err();
    assert_eq!(err.code, INVALID_PARAMS);
    assert_eq!(err.data.unwrap()["reason"], "not_found");

    let bridge = FakeBridge { no_project: true, ..FakeBridge::allowing(&["assets.read"]) };
    let err = dispatch_host(&bridge, &guard, EXT, "host/getAsset", Some(json!({"id": "a1"}))).unwrap_err();
    assert_eq!(err.code, INVALID_PARAMS);
    assert_eq!(err.data.unwrap()["reason"], "no_project");
}

#[test]
fn internal_errors_are_internal_error() {
    let bridge = FakeBridge { internal_error: true, ..FakeBridge::allowing(&["labels.read"]) };
    let (guard, _) = guard();
    assert_eq!(call(&bridge, &guard, "host/listLabels", json!({})), Err(INTERNAL_ERROR));
}

#[test]
fn calls_are_rate_limited_per_second() {
    let bridge = FakeBridge::allowing(&["labels.read"]);
    let (guard, clock) = guard();
    for i in 0..HOST_CALLS_PER_SEC {
        assert!(call(&bridge, &guard, "host/listLabels", json!({})).is_ok(), "{i} 件目");
    }
    let err = dispatch_host(&bridge, &guard, EXT, "host/listLabels", Some(json!({}))).unwrap_err();
    assert_eq!(err.code, INVALID_PARAMS);
    assert_eq!(err.data.unwrap()["reason"], "rate_limited");
    assert_eq!(bridge.call_count(), HOST_CALLS_PER_SEC as usize, "超過分は橋に届かない");
    // 存在しないメソッドは、枠を使わない
    assert_eq!(call(&bridge, &guard, "host/nope", json!({})), Err(METHOD_NOT_FOUND));
    // 1 秒たてば戻る
    clock.advance(1000);
    assert!(call(&bridge, &guard, "host/listLabels", json!({})).is_ok());
}

#[test]
fn oversized_responses_are_refused() {
    let bridge = FakeBridge {
        label_color_bytes: HOST_RESPONSE_BYTES + 1,
        ..FakeBridge::allowing(&["labels.read"])
    };
    let (guard, _) = guard();
    let err = dispatch_host(&bridge, &guard, EXT, "host/listLabels", Some(json!({}))).unwrap_err();
    assert_eq!(err.code, INVALID_PARAMS);
    assert_eq!(err.data.unwrap()["reason"], "response_too_large");
}

#[test]
fn bridge_errors_map_to_contract_codes() {
    let cases = [
        (BridgeError::PermissionDenied("assets.read".into()), PERMISSION_DENIED),
        (BridgeError::NotFound("a1".into()), INVALID_PARAMS),
        (BridgeError::NoProject, INVALID_PARAMS),
        (BridgeError::Internal("x".into()), INTERNAL_ERROR),
    ];
    for (error, code) in cases {
        assert_eq!(unnotator_worker::error::WorkerError::from(error).code, code);
    }
}

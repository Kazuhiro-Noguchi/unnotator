//! JSON-RPC メッセージの分類と、`protocol.ts` の型との形の対応の試験。T009 の先に書く。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use unnotator_worker::error::{self, WorkerError};
use unnotator_worker::message::{
    AssetRef, GetAssetParams, InitializeParams, InitializeResult, LogLevel, Message, ProgressParams,
    RequestId, classify, notification, request, response_err, response_ok,
};

#[test]
fn classifies_request_notification_and_response() {
    let req = classify(json!({"jsonrpc":"2.0","id":7,"method":"detect","params":{"a":1}})).unwrap();
    assert!(matches!(
        req,
        Message::Request { id: RequestId::Num(7), ref method, .. } if method == "detect"
    ));

    let note = classify(json!({"jsonrpc":"2.0","method":"$/progress","params":{"id":7}})).unwrap();
    assert!(matches!(note, Message::Notification { ref method, .. } if method == "$/progress"));

    let ok = classify(json!({"jsonrpc":"2.0","id":7,"result":{"x":1}})).unwrap();
    assert!(matches!(ok, Message::Response { id: Some(RequestId::Num(7)), result: Ok(_) }));

    let err = classify(json!({"jsonrpc":"2.0","id":"h1","error":{"code":-32800,"message":"c"}})).unwrap();
    match err {
        Message::Response { id: Some(RequestId::Str(s)), result: Err(e) } => {
            assert_eq!(s, "h1");
            assert_eq!(e.code, error::REQUEST_CANCELLED);
        }
        other => panic!("想定外: {other:?}"),
    }
}

#[test]
fn rejects_malformed_messages() {
    // jsonrpc が 2.0 でない・要求の id が null・応答に result も error も無い・両方ある・配列（バッチ）
    for bad in [
        json!({"jsonrpc":"1.0","id":1,"method":"x"}),
        json!({"id":1,"method":"x"}),
        json!({"jsonrpc":"2.0","id":null,"method":"x"}),
        json!({"jsonrpc":"2.0","id":1}),
        json!({"jsonrpc":"2.0","id":1,"result":1,"error":{"code":1,"message":"m"}}),
        json!([{"jsonrpc":"2.0","id":1,"method":"x"}]),
        json!("text"),
    ] {
        assert!(classify(bad.clone()).is_err(), "拒否される: {bad}");
    }
}

#[test]
fn builders_produce_protocol_shapes() {
    assert_eq!(
        request(RequestId::Num(3), "echo", json!({"a":1})),
        json!({"jsonrpc":"2.0","id":3,"method":"echo","params":{"a":1}})
    );
    assert_eq!(
        notification("exit", None),
        json!({"jsonrpc":"2.0","method":"exit"})
    );
    assert_eq!(
        response_ok(RequestId::Str("h1".into()), json!(null)),
        json!({"jsonrpc":"2.0","id":"h1","result":null})
    );
    let e = WorkerError::permission_denied("project.read");
    assert_eq!(
        response_err(Some(RequestId::Num(1)), &e)["error"]["code"],
        -33004
    );
}

#[test]
fn initialize_params_serialize_in_camel_case_with_null_project_root() {
    let params = InitializeParams {
        protocol_version: 1,
        app_version: "0.0.1".into(),
        extension: unnotator_worker::message::ExtensionInfo {
            id: "com.example.det".into(),
            version: "1.2.3".into(),
            path: "/ext".into(),
        },
        project_root: None,
        settings: serde_json::Map::new(),
        blob_dir: "/blobs/s1".into(),
        locale: "ja".into(),
        log_level: LogLevel::Info,
    };
    let v = serde_json::to_value(&params).unwrap();
    assert_eq!(v["protocolVersion"], 1);
    assert_eq!(v["blobDir"], "/blobs/s1");
    assert!(v["projectRoot"].is_null(), "projectRoot は null で送る（省略しない）");
    assert_eq!(v["logLevel"], "info");
    assert_eq!(v["extension"]["id"], "com.example.det");
}

#[test]
fn initialize_result_and_progress_deserialize() {
    let r: InitializeResult =
        serde_json::from_value(json!({"protocolVersion":1,"methods":["a","b"],"info":{"gpu":"cpu"}})).unwrap();
    assert_eq!(r.methods, ["a", "b"]);
    let p: ProgressParams = serde_json::from_value(json!({"id":17,"fraction":0.4,"message":"推論中"})).unwrap();
    assert_eq!(p.id, RequestId::Num(17));
    assert_eq!(p.fraction, Some(0.4));
    let p: ProgressParams = serde_json::from_value(json!({"id":"x"})).unwrap();
    assert!(p.fraction.is_none() && p.message.is_none());
}

#[test]
fn asset_ref_and_params_use_protocol_names() {
    let a = AssetRef {
        id: "a1".into(),
        path: "/p/a.jpg".into(),
        media_type: None,
        file_size: 10,
        mtime_ms: 1_700_000_000_000,
        metadata: serde_json::Map::new(),
        item_key: Some("k".into()),
    };
    let v = serde_json::to_value(&a).unwrap();
    assert_eq!(v["fileSize"], 10);
    assert_eq!(v["mtimeMs"], 1_700_000_000_000_i64);
    assert!(v["mediaType"].is_null());
    assert_eq!(v["itemKey"], "k");
    let g: GetAssetParams = serde_json::from_value(json!({"id":"a1","itemKey":"k"})).unwrap();
    assert_eq!(g.item_key.as_deref(), Some("k"));
}

#[test]
fn worker_error_constructors_use_the_contract_codes() {
    assert_eq!(WorkerError::cancelled().code, -32800);
    assert_eq!(WorkerError::env_sync_failed("m", None).code, -33001);
    assert_eq!(WorkerError::crashed("m").code, -33002);
    assert_eq!(WorkerError::timeout().code, -33003);
    assert_eq!(WorkerError::permission_denied("m").code, -33004);
    assert_eq!(WorkerError::method_not_found("m").code, -32601);
    assert_eq!(WorkerError::invalid_params("m", None).code, -32602);
    assert_eq!(WorkerError::internal("m").code, -32603);
}

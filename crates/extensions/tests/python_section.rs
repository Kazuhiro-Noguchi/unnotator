//! マニフェストの `python` セクションの型付きの読み取り（010 の T071。先に書く）。
//!
//! 既定値と範囲の正本は契約のスキーマ（`unnotator-plugin.schema.json` の `python`）。
//! ここの既定値が、スキーマの `default` と一致することも確かめる（値を二重に決めない）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod support;

use std::time::Duration;

use serde_json::{Value, json};
use support::manifest;
use unnotator_extensions::manifest::Manifest;
use unnotator_extensions::manifest::python::{Gpu, Lifetime, PythonSection, Runner};

fn section(python: Value) -> Result<PythonSection, unnotator_extensions::error::ExtensionError> {
    PythonSection::from_value(&python)
}

#[test]
fn minimal_section_gets_the_documented_defaults() {
    let s = section(json!({"runner": "uv", "module": "my_worker"})).unwrap();
    assert_eq!(s.runner, Runner::Uv);
    assert_eq!(s.module, "my_worker");
    assert_eq!(s.project, "python");
    assert_eq!(s.requires_python, None);
    assert_eq!(s.lifetime, Lifetime::OnDemand);
    assert_eq!(s.idle_timeout, Duration::from_secs(300));
    assert_eq!(s.startup_timeout, Duration::from_secs(30));
    assert_eq!(s.request_timeout, Duration::from_secs(600));
    assert_eq!(s.gpu, Gpu::None);
}

#[test]
fn every_field_can_be_given() {
    let s = section(json!({
        "runner": "system",
        "project": "worker/py",
        "module": "pkg.sub.main",
        "requiresPython": ">=3.10",
        "lifetime": "persistent",
        "idleTimeoutSec": 10,
        "startupTimeoutSec": 1,
        "requestTimeoutSec": 1,
        "gpu": "required"
    }))
    .unwrap();
    assert_eq!(s.runner, Runner::System);
    assert_eq!(s.project, "worker/py");
    assert_eq!(s.module, "pkg.sub.main");
    assert_eq!(s.requires_python.as_deref(), Some(">=3.10"));
    assert_eq!(s.lifetime, Lifetime::Persistent);
    assert_eq!(s.idle_timeout, Duration::from_secs(10));
    assert_eq!(s.startup_timeout, Duration::from_secs(1));
    assert_eq!(s.request_timeout, Duration::from_secs(1));
    assert_eq!(s.gpu, Gpu::Required);
    assert_eq!(section(json!({"runner": "uv", "module": "m", "gpu": "optional"})).unwrap().gpu, Gpu::Optional);
}

#[test]
fn invalid_sections_are_rejected() {
    let bad = [
        json!({"module": "m"}),                                       // runner が無い
        json!({"runner": "uv"}),                                      // module が無い
        json!({"runner": "conda", "module": "m"}),                    // 未知の runner
        json!({"runner": "uv", "module": ""}),
        json!({"runner": "uv", "module": "bad-module"}),
        json!({"runner": "uv", "module": "1abc"}),
        json!({"runner": "uv", "module": "a..b"}),
        json!({"runner": "uv", "module": "m", "lifetime": "forever"}),
        json!({"runner": "uv", "module": "m", "gpu": "maybe"}),
        json!({"runner": "uv", "module": "m", "idleTimeoutSec": 9}),  // 最小 10
        json!({"runner": "uv", "module": "m", "startupTimeoutSec": 0}),
        json!({"runner": "uv", "module": "m", "requestTimeoutSec": 0}),
        json!({"runner": "uv", "module": "m", "requestTimeoutSec": 1.5}),
        json!({"runner": "uv", "module": "m", "requestTimeoutSec": "10"}),
        json!({"runner": "uv", "module": "m", "project": "/abs"}),
        json!({"runner": "uv", "module": "m", "project": "../up"}),
        json!({"runner": "uv", "module": "m", "project": "a\\b"}),
        json!({"runner": "uv", "module": "m", "project": ""}),
        json!({"runner": "uv", "module": "m", "requiresPython": 3}),
        json!("uv"),
        json!(null),
    ];
    for value in bad {
        assert!(section(value.clone()).is_err(), "拒否される: {value}");
    }
}

#[test]
fn defaults_match_the_schema_defaults() {
    let schema: Value = serde_json::from_str(unnotator_extensions::MANIFEST_SCHEMA).unwrap();
    let props = &schema["$defs"]["python"]["properties"];
    let s = section(json!({"runner": "uv", "module": "m"})).unwrap();
    assert_eq!(props["project"]["default"], json!(s.project));
    assert_eq!(props["lifetime"]["default"], json!("on-demand"));
    assert_eq!(props["idleTimeoutSec"]["default"], json!(s.idle_timeout.as_secs()));
    assert_eq!(props["startupTimeoutSec"]["default"], json!(s.startup_timeout.as_secs()));
    assert_eq!(props["requestTimeoutSec"]["default"], json!(s.request_timeout.as_secs()));
    assert_eq!(props["gpu"]["default"], json!("none"));
    // 範囲の下限
    assert_eq!(props["idleTimeoutSec"]["minimum"], json!(10));
    assert_eq!(props["startupTimeoutSec"]["minimum"], json!(1));
    assert_eq!(props["requestTimeoutSec"]["minimum"], json!(1));
}

#[test]
fn manifest_without_python_has_no_section_and_with_python_has_one() {
    let plain = Manifest::from_value(manifest("com.example.text", "1.0.0").build()).unwrap();
    assert_eq!(plain.python_section().unwrap(), None);

    let with_python = Manifest::from_value(
        manifest("com.example.det", "1.0.0")
            .set("python", json!({"runner": "uv", "module": "det"}))
            .build(),
    )
    .unwrap();
    let section = with_python.python_section().unwrap().unwrap();
    assert_eq!(section.module, "det");

    let broken = Manifest::from_value(
        manifest("com.example.bad", "1.0.0")
            .set("python", json!({"runner": "uv"}))
            .build(),
    )
    .unwrap();
    assert!(broken.python_section().is_err());
}

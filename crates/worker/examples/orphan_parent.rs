//! 親が異常終了したときに、ワーカーが残らないかを試すための、補助の親プロセス（`tests/orphan.rs` が使う）。
//!
//! 使い方: `orphan_parent <python> <module> <work_dir> <busy 0|1> <with_child 0|1>`
//! 本番と同じ `process::spawn` でワーカーを起動し、`initialize` のあと、必要なら処理中にして、
//! ワーカーの PID（と、ワーカーの子の PID）を標準出力に書く。そのあと、強制終了されるまで眠る。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::io::{BufReader, Write};
use std::path::PathBuf;

use serde_json::{Value, json};
use unnotator_worker::framing::{parse_body, read_frame, write_frame};
use unnotator_worker::process::{SpawnSpec, spawn};

fn send(stdin: &mut impl Write, value: &Value) {
    write_frame(stdin, value.to_string().as_bytes()).expect("書ける");
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let [_, python, module, work_dir, busy, with_child] = args.as_slice() else {
        eprintln!("usage: orphan_parent <python> <module> <work_dir> <busy> <with_child>");
        std::process::exit(2);
    };
    let spawned = spawn(&SpawnSpec {
        python: PathBuf::from(python),
        module: module.clone(),
        work_dir: PathBuf::from(work_dir),
    })
    .expect("起動できる");
    let pid = spawned.process.pid();
    let mut stdin = spawned.stdin;
    let mut stdout = BufReader::new(spawned.stdout);
    let blob_dir = std::env::temp_dir();
    send(
        &mut stdin,
        &json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {"blobDir": blob_dir}}),
    );
    let init = parse_body(&read_frame(&mut stdout).expect("読める").expect("応答がある")).expect("JSON");
    assert!(init["result"]["methods"].is_array());
    println!("worker={pid}");
    if with_child == "1" {
        send(&mut stdin, &json!({"jsonrpc": "2.0", "id": 1, "method": "spawn_child", "params": {}}));
        let reply = parse_body(&read_frame(&mut stdout).expect("読める").expect("応答がある")).expect("JSON");
        println!("child={}", reply["result"]["childPid"]);
    }
    if busy == "1" {
        send(&mut stdin, &json!({"jsonrpc": "2.0", "id": 2, "method": "hang", "params": {"sec": 60}}));
    }
    println!("ready");
    std::io::stdout().flush().expect("書ける");
    // 強制終了されるまで眠る（stdin のパイプは持ったまま）
    loop {
        std::thread::sleep(std::time::Duration::from_secs(1));
        let _ = &stdin;
        let _ = &spawned.process;
    }
}

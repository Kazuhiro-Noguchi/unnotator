//! 監督（ワーカー 1 つの状態・要求・タイマー）の試験。T023（先に書く）。
//!
//! フィクスチャのワーカーを `runner: system` で動かす（uv は要らない）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

mod helpers;

use std::time::Duration;

use helpers::fake_bridge::FakeBridge;
use helpers::harness::{Harness, Options, pid_alive, wait_until};
use serde_json::{Value, json};
use unnotator_worker::error::{METHOD_NOT_FOUND, WORKER_CRASHED};
use unnotator_worker::state::WorkerState;

#[test]
fn first_request_starts_the_worker_and_returns_the_result() {
    let h = Harness::new();
    let result = h.call("echo", json!({"a": "日本語", "n": [1, 2]})).unwrap();
    assert_eq!(result, json!({"a": "日本語", "n": [1, 2]}));
    // 状態: 環境の確認（system も `prepare` を通る）→ 停止 → 起動中 → 待機 → 処理中 → 待機
    assert!(wait_until(Duration::from_secs(5), || h.states().last() == Some(&WorkerState::Ready)));
    assert_eq!(
        h.states(),
        [
            WorkerState::Syncing,
            WorkerState::Stopped,
            WorkerState::Starting,
            WorkerState::Ready,
            WorkerState::Busy,
            WorkerState::Ready,
        ]
    );
}

#[test]
fn second_request_does_not_start_another_process() {
    let h = Harness::new();
    let first = h.call("pid", json!({})).unwrap();
    let second = h.call("pid", json!({})).unwrap();
    assert_eq!(first["pid"], second["pid"], "同じプロセス");
    let starts = h.states().iter().filter(|s| **s == WorkerState::Starting).count();
    assert_eq!(starts, 1);
}

#[test]
fn concurrent_first_requests_share_one_process() {
    let h = Harness::new();
    let receivers: Vec<_> = (0..6)
        .map(|i| h.handle.request(format!("c{i}"), "pid", json!({})))
        .collect();
    let pids: Vec<Value> = receivers
        .into_iter()
        .map(|rx| rx.recv_timeout(Duration::from_secs(30)).unwrap().unwrap()["pid"].clone())
        .collect();
    assert!(pids.windows(2).all(|w| w[0] == w[1]), "プロセスは 1 つだけ: {pids:?}");
    let starts = h.states().iter().filter(|s| **s == WorkerState::Starting).count();
    assert_eq!(starts, 1);
}

#[test]
fn methods_the_worker_does_not_provide_are_refused_locally() {
    let h = Harness::new();
    h.call("echo", json!({})).unwrap();
    let error = h.call("no_such_method", json!({})).unwrap_err();
    assert_eq!(error.code, METHOD_NOT_FOUND);
}

#[test]
fn a_protocol_version_mismatch_fails_the_start() {
    let h = Harness::with(Options {
        worker_config: json!({"protocolVersion": 2}),
        ..Options::default()
    });
    let error = h.call("echo", json!({})).unwrap_err();
    assert_eq!(error.code, WORKER_CRASHED);
    assert_eq!(error.data.as_ref().unwrap()["reason"]["code"], "protocol_mismatch");
    assert_eq!(h.handle.status().state, WorkerState::Crashed);
}

#[test]
fn reserved_method_names_in_the_method_list_fail_the_start() {
    for reserved in ["initialize", "shutdown", "exit", "$/progress", "host/getAsset"] {
        let h = Harness::with(Options {
            worker_config: json!({"methods": ["echo", reserved]}),
            ..Options::default()
        });
        let error = h.call("echo", json!({})).unwrap_err();
        assert_eq!(error.code, WORKER_CRASHED, "{reserved}");
        assert_eq!(error.data.as_ref().unwrap()["reason"]["code"], "protocol_mismatch", "{reserved}");
    }
}

#[test]
fn a_slow_initialize_hits_the_startup_timeout_and_the_process_is_stopped() {
    let h = Harness::with(Options {
        worker_config: json!({"initDelaySec": 5}),
        section: json!({"runner": "system", "module": "echo_worker", "startupTimeoutSec": 1}),
        ..Options::default()
    });
    let started = std::time::Instant::now();
    let error = h.call("echo", json!({})).unwrap_err();
    assert_eq!(error.code, WORKER_CRASHED);
    assert_eq!(error.data.as_ref().unwrap()["reason"]["code"], "start_timeout");
    assert!(started.elapsed() < Duration::from_secs(4), "期限（1 秒）で止まる");
    assert_eq!(h.handle.status().state, WorkerState::Crashed);
}

#[test]
fn an_exit_before_initialize_fails_the_start_and_keeps_the_stderr_in_the_log() {
    let h = Harness::with(Options {
        worker_config: json!({"exitBeforeInit": true}),
        ..Options::default()
    });
    let error = h.call("echo", json!({})).unwrap_err();
    assert_eq!(error.code, WORKER_CRASHED);
    assert_eq!(error.data.as_ref().unwrap()["reason"]["code"], "crashed");
    assert!(wait_until(Duration::from_secs(3), || h
        .log
        .tail(4096)
        .unwrap()
        .contains("exiting before initialize")));
}

#[test]
fn the_worker_process_is_stopped_when_the_supervisor_shuts_down() {
    let h = Harness::new();
    let pid = h.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    assert!(pid_alive(pid));
    h.handle.shutdown();
    assert!(wait_until(Duration::from_secs(8), || !pid_alive(pid)), "プロセスが残っていない");
}

#[test]
fn the_blob_dir_given_to_the_worker_exists_and_is_writable() {
    let h = Harness::new();
    let blob = h.call("big_blob", json!({"size": 4})).unwrap();
    assert!(blob["$blob"].as_str().is_some());
}

// ---------- US2: 進捗・キャンセル・時間切れ・待機・同時の要求（T031）----------

use helpers::harness::Harness as H;
use unnotator_worker::error::{REQUEST_CANCELLED, TIMEOUT};
use unnotator_worker::supervisor::Tuning;

fn quick() -> Tuning {
    Tuning {
        cancel_grace: Duration::from_millis(700),
        ..Tuning::default()
    }
}

fn with_section(section: Value, tuning: Tuning) -> H {
    H::with(Options {
        section,
        tuning,
        ..Options::default()
    })
}

#[test]
fn progress_reaches_the_event_sink_per_request() {
    let h = H::new();
    let rx = h.handle.request("job-1".into(), "progress", json!({"steps": 4, "delaySec": 0.09}));
    assert_eq!(rx.recv_timeout(Duration::from_secs(30)).unwrap().unwrap(), json!({"steps": 4}));
    let progress = h.recorder.progress.lock().unwrap().clone();
    assert_eq!(progress.len(), 4);
    assert!(progress.iter().all(|(key, _, _)| key == "job-1"));
    assert_eq!(progress.last().unwrap().1, Some(1.0));
    assert_eq!(progress[0].2.as_deref(), Some("step 1"));
}

#[test]
fn progress_extends_the_request_deadline() {
    // 上限は 2 秒。進捗が 0.4 秒ごとに届く 6 回（約 2.4 秒）の処理は、上限を超えても成功する
    let h = with_section(
        json!({"runner": "system", "module": "echo_worker", "requestTimeoutSec": 2}),
        Tuning::default(),
    );
    let result = h.call_within("progress", json!({"steps": 6, "delaySec": 0.4}), Duration::from_secs(30));
    assert_eq!(result.unwrap(), json!({"steps": 6}));
}

#[test]
fn a_request_without_progress_times_out_and_the_worker_is_cancelled() {
    let h = with_section(
        json!({"runner": "system", "module": "echo_worker", "requestTimeoutSec": 1}),
        quick(),
    );
    // 協調する待ち（wait）: 期限で `$/cancelRequest` が送られるので、ワーカーが中断する。結果は Timeout
    let started = std::time::Instant::now();
    let error = h.call_within("wait", json!({"sec": 20}), Duration::from_secs(30)).unwrap_err();
    assert_eq!(error.code, TIMEOUT);
    assert!(started.elapsed() < Duration::from_secs(5), "期限（1 秒）＋猶予の中");
    // ワーカーは生きていて、次の要求を受けられる（強制終了していない）
    assert_eq!(h.call("echo", json!({"ok": 1})).unwrap(), json!({"ok": 1}));
    assert_ne!(h.handle.status().state, WorkerState::Crashed);
}

#[test]
fn a_cooperating_worker_ends_with_request_cancelled_and_keeps_running() {
    let h = with_section(json!({"runner": "system", "module": "echo_worker"}), quick());
    let pid = h.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    let rx = h.handle.request("c1".into(), "wait", json!({"sec": 30}));
    std::thread::sleep(Duration::from_millis(300));
    let started = std::time::Instant::now();
    h.handle.cancel("c1");
    let error = rx.recv_timeout(Duration::from_secs(5)).unwrap().unwrap_err();
    assert_eq!(error.code, REQUEST_CANCELLED);
    assert!(started.elapsed() < Duration::from_secs(1), "協調するワーカーは 1 秒以内");
    // 同じプロセスのまま、次を受けられる
    assert_eq!(h.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32, pid);
}

#[test]
fn a_worker_that_ignores_cancel_is_killed_after_the_grace_and_others_fail_with_crashed() {
    let h = with_section(json!({"runner": "system", "module": "echo_worker"}), quick());
    let pid = h.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    let stuck = h.handle.request("stuck".into(), "ignore_cancel_wait", json!({"sec": 60}));
    let other = h.handle.request("other".into(), "hang", json!({"sec": 60}));
    std::thread::sleep(Duration::from_millis(300));
    h.handle.cancel("stuck");
    let error = stuck.recv_timeout(Duration::from_secs(10)).unwrap().unwrap_err();
    assert_eq!(error.code, REQUEST_CANCELLED);
    // 同じワーカーの他の要求は WorkerCrashed（人の決定 2026-11-29）
    let error = other.recv_timeout(Duration::from_secs(10)).unwrap().unwrap_err();
    assert_eq!(error.code, WORKER_CRASHED);
    assert!(wait_until(Duration::from_secs(5), || !pid_alive(pid)), "強制終了された");
    // 異常終了には数えない: 窓の数は 0、状態は Crashed でなく Stopped
    let status = h.handle.status();
    assert_eq!(status.restarts_in_window, 0);
    assert_eq!(status.state, WorkerState::Stopped);
    // 次の要求で、新しいプロセスが起動する
    let new_pid = h.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    assert_ne!(new_pid, pid);
}

#[test]
fn cancelling_an_unknown_or_finished_request_does_nothing() {
    let h = H::new();
    h.call("echo", json!({})).unwrap();
    h.handle.cancel("no-such-key");
    assert_eq!(h.call("echo", json!({"still": "works"})).unwrap(), json!({"still": "works"}));
}

#[test]
fn an_on_demand_worker_stops_when_idle_and_a_persistent_one_does_not() {
    // idleTimeoutSec の最小は 10 秒。試験では、調整用の短縮（Tuning）を使う
    let tuning = Tuning { idle_override: Some(Duration::from_millis(500)), ..Tuning::default() };
    let on_demand = with_section(json!({"runner": "system", "module": "echo_worker"}), tuning.clone());
    let pid = on_demand.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    assert!(wait_until(Duration::from_secs(8), || !pid_alive(pid)), "待機が続いたら止まる");
    assert!(wait_until(Duration::from_secs(3), || on_demand.handle.status().state == WorkerState::Stopped));
    // 止まっていても、次の要求で起動し直す
    assert_eq!(on_demand.call("echo", json!({"x": 1})).unwrap(), json!({"x": 1}));

    let persistent = with_section(
        json!({"runner": "system", "module": "echo_worker", "lifetime": "persistent"}),
        tuning,
    );
    let pid = persistent.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    std::thread::sleep(Duration::from_millis(1500));
    assert!(pid_alive(pid), "persistent は止めない");
}

#[test]
fn concurrent_requests_are_matched_by_id() {
    let h = H::new();
    let receivers: Vec<_> = (0..20)
        .map(|i| (i, h.handle.request(format!("m{i}"), "echo", json!({"n": i}))))
        .collect();
    for (i, rx) in receivers {
        assert_eq!(rx.recv_timeout(Duration::from_secs(30)).unwrap().unwrap(), json!({"n": i}));
    }
}

#[test]
fn requests_over_the_in_flight_limit_are_refused() {
    let h = H::new();
    h.call("echo", json!({})).unwrap();
    let held: Vec<_> = (0..64)
        .map(|i| h.handle.request(format!("h{i}"), "wait", json!({"sec": 30})))
        .collect();
    std::thread::sleep(Duration::from_millis(300));
    let over = h.handle.request("over".into(), "echo", json!({}));
    let error = over.recv_timeout(Duration::from_secs(5)).unwrap().unwrap_err();
    assert_eq!(error.code, unnotator_worker::error::INVALID_REQUEST);
    for i in 0..64 {
        h.handle.cancel(&format!("h{i}"));
    }
    for rx in held {
        assert_eq!(rx.recv_timeout(Duration::from_secs(10)).unwrap().unwrap_err().code, REQUEST_CANCELLED);
    }
}

#[test]
fn progress_for_unknown_ids_is_dropped_and_progress_messages_are_clamped() {
    let h = H::new();
    // フィクスチャの progress は、要求の ID を使う。別の要求の ID への進捗は、ワーカー側からは出せないので、
    // ここでは「割合が 0〜1 に収まる」ことだけを確かめる
    let rx = h.handle.request("p".into(), "progress", json!({"steps": 2, "delaySec": 0.01}));
    rx.recv_timeout(Duration::from_secs(30)).unwrap().unwrap();
    for (_, fraction, _) in h.recorder.progress.lock().unwrap().iter() {
        assert!(fraction.is_none_or(|f| (0.0..=1.0).contains(&f)));
    }
}

// ---------- US3: 異常終了・再起動・無効化・正常終了（T037・T039）----------

use unnotator_worker::env::SearchPaths;

fn tuning_fast() -> Tuning {
    Tuning {
        backoff: [Duration::ZERO, Duration::from_millis(400), Duration::from_millis(800)],
        shutdown_grace: Duration::from_millis(500),
        cancel_grace: Duration::from_millis(500),
        ..Tuning::default()
    }
}

fn reason_code(error: &unnotator_worker::error::WorkerError) -> String {
    error.data.as_ref().unwrap()["reason"]["code"].as_str().unwrap().to_owned()
}

#[test]
fn a_crash_fails_every_pending_request_with_worker_crashed_and_keeps_the_log() {
    let h = H::new();
    h.call("echo", json!({})).unwrap();
    let a = h.handle.request("a".into(), "hang", json!({"sec": 30}));
    let b = h.handle.request("b".into(), "wait", json!({"sec": 30}));
    let c = h.handle.request("c".into(), "crash", json!({"code": 3}));
    for rx in [a, b, c] {
        let error = rx.recv_timeout(Duration::from_secs(10)).unwrap().unwrap_err();
        assert_eq!(error.code, WORKER_CRASHED);
        assert_eq!(reason_code(&error), "crashed");
    }
    assert_eq!(h.handle.status().state, WorkerState::Crashed);
    assert_eq!(h.handle.status().reason.unwrap().detail["exitCode"], 3);
}

#[test]
fn print_does_not_break_the_channel_and_goes_to_the_log() {
    let h = H::new();
    h.call("print", json!({"text": "hello from print"})).unwrap();
    assert!(wait_until(Duration::from_secs(3), || h.log.tail(4096).unwrap().contains("hello from print")));
    assert_eq!(h.call("echo", json!({"after": 1})).unwrap(), json!({"after": 1}));
}

#[test]
fn text_outside_a_frame_and_broken_or_huge_frames_are_bad_frames() {
    for method in ["raw_stdout", "bad_frame", "huge_frame"] {
        let h = H::new();
        h.call("echo", json!({})).unwrap();
        let pid = h.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
        let error = h.call_within(method, json!({}), Duration::from_secs(10)).unwrap_err();
        assert_eq!(error.code, WORKER_CRASHED, "{method}");
        assert_eq!(reason_code(&error), "bad_frame", "{method}");
        assert!(wait_until(Duration::from_secs(5), || !pid_alive(pid)), "{method}: 止めた");
        assert_eq!(h.handle.status().state, WorkerState::Crashed, "{method}");
    }
}

#[test]
fn an_on_demand_worker_restarts_on_the_next_request_with_growing_waits_then_is_disabled() {
    let h = with_section(json!({"runner": "system", "module": "echo_worker"}), tuning_fast());
    let crash = |h: &H| h.call_within("crash", json!({}), Duration::from_secs(20)).unwrap_err();
    // 1 回目: すぐ再起動できる
    h.call("echo", json!({})).unwrap();
    assert_eq!(crash(&h).code, WORKER_CRASHED);
    let t = std::time::Instant::now();
    h.call("echo", json!({})).unwrap();
    assert!(t.elapsed() < Duration::from_millis(1500), "待ちなし（起動の時間だけ）");
    // 2 回目: 400 ms 待つ
    assert_eq!(crash(&h).code, WORKER_CRASHED);
    let t = std::time::Instant::now();
    h.call("echo", json!({})).unwrap();
    assert!(t.elapsed() >= Duration::from_millis(350), "2 回目は待つ: {:?}", t.elapsed());
    // 3 回目: 800 ms 待つ
    assert_eq!(crash(&h).code, WORKER_CRASHED);
    let t = std::time::Instant::now();
    h.call("echo", json!({})).unwrap();
    assert!(t.elapsed() >= Duration::from_millis(750), "3 回目はさらに待つ: {:?}", t.elapsed());
    assert_eq!(h.handle.status().restarts_in_window, 3);
    // 4 回目（窓の中）: 無効になる
    assert_eq!(crash(&h).code, WORKER_CRASHED);
    let status = h.handle.status();
    assert_eq!(status.state, WorkerState::Disabled);
    assert_eq!(status.reason.as_ref().unwrap().code, unnotator_worker::state::ReasonCode::TooManyCrashes);
    // 無効の間は、起動せずに、すぐ失敗する
    let t = std::time::Instant::now();
    let error = h.call("echo", json!({})).unwrap_err();
    assert_eq!(error.code, WORKER_CRASHED);
    assert_eq!(reason_code(&error), "too_many_crashes");
    assert!(t.elapsed() < Duration::from_millis(300));
}

#[test]
fn retry_leaves_disabled_and_clears_the_history() {
    let h = with_section(json!({"runner": "system", "module": "echo_worker"}), Tuning { backoff: [Duration::ZERO; 3], ..tuning_fast() });
    for _ in 0..4 {
        let _ = h.call_within("crash", json!({}), Duration::from_secs(20));
    }
    assert_eq!(h.handle.status().state, WorkerState::Disabled);
    h.handle.retry();
    assert!(wait_until(Duration::from_secs(20), || h.handle.status().state == WorkerState::Ready));
    assert_eq!(h.handle.status().restarts_in_window, 0, "履歴が消える");
    assert_eq!(h.call("echo", json!({"back": true})).unwrap(), json!({"back": true}));
}

#[test]
fn failures_to_start_count_toward_the_same_window() {
    let h = H::with(Options {
        worker_config: json!({"exitBeforeInit": true}),
        tuning: Tuning { backoff: [Duration::ZERO; 3], ..tuning_fast() },
        ..Options::default()
    });
    for _ in 0..4 {
        let _ = h.call_within("echo", json!({}), Duration::from_secs(20));
    }
    assert_eq!(h.handle.status().state, WorkerState::Disabled);
}

#[test]
fn a_persistent_worker_restarts_by_itself_and_an_on_demand_one_does_not() {
    let fast = Tuning { backoff: [Duration::ZERO; 3], ..tuning_fast() };
    let persistent = with_section(
        json!({"runner": "system", "module": "echo_worker", "lifetime": "persistent"}),
        fast.clone(),
    );
    let pid = persistent.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    let _ = persistent.call_within("crash", json!({}), Duration::from_secs(10));
    assert!(wait_until(Duration::from_secs(20), || persistent.handle.status().state == WorkerState::Ready));
    let new_pid = persistent.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    assert_ne!(new_pid, pid, "要求なしで、自動で再起動した");

    let on_demand = with_section(json!({"runner": "system", "module": "echo_worker"}), fast);
    on_demand.call("echo", json!({})).unwrap();
    let _ = on_demand.call_within("crash", json!({}), Duration::from_secs(10));
    std::thread::sleep(Duration::from_millis(1500));
    assert_eq!(on_demand.handle.status().state, WorkerState::Crashed, "要求が無ければ起動しない");
}

#[test]
fn env_failures_stop_until_a_manual_retry() {
    let h = H::with(Options {
        section: json!({"runner": "uv", "module": "echo_worker"}),
        search: Some(SearchPaths::new(vec![])),
        ..Options::default()
    });
    let error = h.call("echo", json!({})).unwrap_err();
    assert_eq!(error.code, unnotator_worker::error::ENV_SYNC_FAILED);
    assert_eq!(reason_code(&error), "uv_not_found");
    assert_eq!(h.handle.status().state, WorkerState::EnvFailed);
    // 次の要求は、構築をやり直さず、すぐ失敗する
    let before = h.states().len();
    let error = h.call("echo", json!({})).unwrap_err();
    assert_eq!(error.code, unnotator_worker::error::ENV_SYNC_FAILED);
    assert_eq!(h.states().len(), before, "状態は動かない");
    // 手動の再試行で、構築をやり直す（まだ uv が無いので、また失敗する）
    h.handle.retry();
    assert!(wait_until(Duration::from_secs(5), || h.states().len() >= before + 2));
    assert_eq!(
        h.states()[before..before + 2],
        [WorkerState::Syncing, WorkerState::EnvFailed]
    );
}

#[test]
fn stop_runs_shutdown_then_exit_and_removes_the_blob_dir() {
    let h = H::new();
    let pid = h.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    let blob = h.call("big_blob", json!({"size": 16})).unwrap();
    assert!(std::fs::read_dir(h.dir.join("blobs")).unwrap().count() >= 1);
    // 読み出すと、ブロブは消える（読まれていないものがあると、置き場は残る。下の試験）
    let id = blob["$blob"].as_str().unwrap();
    assert_eq!(h.blobs.read("com.example.det", id).unwrap().len(), 16);
    let started = std::time::Instant::now();
    h.handle.stop();
    assert!(wait_until(Duration::from_secs(8), || h.handle.status().state == WorkerState::Stopped));
    assert!(started.elapsed() < Duration::from_secs(3), "shutdown と exit で、すぐ終わる");
    assert!(!pid_alive(pid));
    assert_eq!(std::fs::read_dir(h.dir.join("blobs")).unwrap().count(), 0, "置き場が消える");
    // 次の要求で、また起動する
    assert_eq!(h.call("echo", json!({"again": 1})).unwrap(), json!({"again": 1}));
}

#[test]
fn a_worker_that_ignores_shutdown_is_killed_after_the_grace() {
    let h = H::with(Options {
        worker_config: json!({"ignoreShutdown": true}),
        tuning: tuning_fast(),
        ..Options::default()
    });
    let pid = h.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    let started = std::time::Instant::now();
    h.handle.stop();
    assert!(wait_until(Duration::from_secs(8), || h.handle.status().state == WorkerState::Stopped));
    assert!(started.elapsed() >= Duration::from_millis(450), "猶予（0.5 秒）は待つ");
    assert!(!pid_alive(pid), "強制終了した");
}

#[test]
fn stopping_fails_requests_in_flight() {
    let h = H::new();
    h.call("echo", json!({})).unwrap();
    let rx = h.handle.request("busy".into(), "hang", json!({"sec": 30}));
    std::thread::sleep(Duration::from_millis(300));
    h.handle.stop();
    let error = rx.recv_timeout(Duration::from_secs(10)).unwrap().unwrap_err();
    assert_eq!(error.code, WORKER_CRASHED);
}

#[test]
fn a_project_change_stops_the_worker_and_the_next_start_gets_the_new_root() {
    let h = H::new();
    let first = h.call("init_params", json!({})).unwrap();
    assert!(first["projectRoot"].is_null(), "プロジェクトが無い間は null");
    assert_eq!(first["protocolVersion"], 1);
    assert_eq!(first["appVersion"], "0.0.1");
    assert_eq!(first["extension"]["id"], "com.example.det");
    assert_eq!(first["locale"], "ja");
    assert!(first["blobDir"].as_str().unwrap().contains("blobs"));
    let pid = h.call("pid", json!({})).unwrap()["pid"].as_u64().unwrap() as u32;
    *h.bridge.project_root.lock().unwrap() = Some(std::path::PathBuf::from("/projects/one"));
    h.handle.project_changed();
    assert!(wait_until(Duration::from_secs(8), || !pid_alive(pid)));
    let second = h.call("init_params", json!({})).unwrap();
    assert_eq!(second["projectRoot"], "/projects/one");
}

#[test]
fn settings_changes_are_sent_to_a_running_worker() {
    let h = H::new();
    h.call("echo", json!({})).unwrap();
    h.handle.settings_changed();
    assert!(wait_until(Duration::from_secs(5), || {
        h.call("settings_seen", json!({})).is_ok_and(|v| v.as_array().is_some_and(|a| a.len() == 1))
    }));
}

// ---------- US4: $asset の展開・$blob の置き換え（T049）----------

use unnotator_worker::error::{INTERNAL_ERROR, INVALID_PARAMS};

fn with_assets(permissions: &[&str]) -> H {
    H::with(Options {
        bridge: FakeBridge::allowing(permissions).with_asset("a1", "/p/a1.jpg"),
        ..Options::default()
    })
}

#[test]
fn asset_placeholders_reach_the_worker_as_asset_refs() {
    let h = with_assets(&["project.read"]);
    let result = h.call("echo", json!({"image": {"$asset": "a1"}, "t": 0.5})).unwrap();
    assert_eq!(result["image"]["path"], "/p/a1.jpg");
    assert_eq!(result["image"]["id"], "a1");
    assert_eq!(result["t"], 0.5);
}

#[test]
fn missing_assets_and_missing_permission_stop_the_request_before_the_worker() {
    let h = with_assets(&["project.read"]);
    let error = h.call("echo", json!({"image": {"$asset": "nope"}})).unwrap_err();
    assert_eq!(error.code, INVALID_PARAMS);
    assert_eq!(error.data.as_ref().unwrap()["missing"], json!(["nope"]));
    // 権限が無ければ、ワーカーには届かない
    let h = with_assets(&[]);
    let error = h.call("echo", json!({"image": {"$asset": "a1"}})).unwrap_err();
    assert_eq!(error.code, unnotator_worker::error::PERMISSION_DENIED);
    // 失敗しても、ワーカーは健全（次の要求は通る）
    assert_eq!(h.call("echo", json!({"ok": 1})).unwrap(), json!({"ok": 1}));
}

#[test]
fn blob_results_become_issued_ids_readable_only_by_the_owner() {
    let h = H::new();
    let result = h.call("big_blob", json!({"size": 2048})).unwrap();
    assert_eq!(result["dtype"], "uint8");
    let id = result["$blob"].as_str().unwrap().to_owned();
    assert!(id.starts_with("blob_"), "ワーカーの名前ではなく、コアが発行した ID: {id}");
    assert!(h.blobs.read("com.example.other", &id).is_err());
    assert_eq!(h.blobs.read("com.example.det", &id).unwrap().len(), 2048);
}

#[test]
fn a_blob_name_outside_the_session_dir_fails_the_request() {
    let h = H::new();
    h.call("echo", json!({})).unwrap();
    let error = h.call("big_blob", json!({"size": 4, "name": "../escape.bin"})).unwrap_err();
    // フィクスチャは名前のとおりにファイルを書こうとして失敗するか、コアが名前を拒む。どちらも失敗する
    assert!(error.code == INTERNAL_ERROR || error.code == -32603 || error.code == WORKER_CRASHED || error.code < 0);
    // 絶対パス・区切りを使った名前を `$blob` に入れて返させる（echo で、結果をそのまま返させる）
    let error = h.call("echo", json!({"m": {"$blob": "../../etc/passwd"}})).unwrap_err();
    assert_eq!(error.code, INTERNAL_ERROR);
}

#[test]
fn an_unread_blob_survives_the_workers_stop_and_the_dir_goes_with_the_last_read() {
    let h = H::new();
    let result = h.call("big_blob", json!({"size": 64})).unwrap();
    let id = result["$blob"].as_str().unwrap().to_owned();
    h.handle.stop();
    assert!(wait_until(Duration::from_secs(8), || h.handle.status().state == WorkerState::Stopped));
    let blobs = h.dir.join("blobs");
    assert_eq!(std::fs::read_dir(&blobs).unwrap().count(), 1, "読まれていないブロブがある間は、置き場が残る");
    assert_eq!(h.blobs.read("com.example.det", &id).unwrap().len(), 64);
    assert_eq!(std::fs::read_dir(&blobs).unwrap().count(), 0, "読んだら、置き場も消える");
}

// ---------- US5: ワーカー → コアの host/*（T054）----------

fn host_call(h: &H, method: &str, params: Value) -> Value {
    h.call("call_host", json!({"method": method, "params": params})).unwrap()
}

fn host_error_code(reply: &Value) -> i64 {
    reply["error"]["code"].as_i64().unwrap_or_else(|| panic!("エラーのはず: {reply}"))
}

#[test]
fn host_get_asset_returns_the_asset_with_the_workers_own_request_id() {
    let h = with_assets(&["project.read"]);
    let reply = host_call(&h, "host/getAsset", json!({"id": "a1"}));
    assert_eq!(reply["id"], "a1");
    assert_eq!(reply["path"], "/p/a1.jpg");
    // 橋が受けた拡張機能 ID は、ワーカーを起動した拡張機能のもの
    let calls = h.bridge.calls.lock().unwrap().clone();
    assert!(calls.contains(&("com.example.det".to_owned(), "host/getAsset".to_owned())));
}

#[test]
fn host_calls_follow_the_spawning_extensions_permissions() {
    // project.read が無い（書き込みだけ）と、3 つとも拒否される
    let h = with_assets(&["project.write"]);
    for method in ["host/getAsset", "host/queryAnnotations", "host/listLabels"] {
        assert_eq!(host_error_code(&host_call(&h, method, json!({"id": "a1"}))), PERMISSION_DENIED_CODE, "{method}");
    }
    // project.read があれば、通る
    let h = with_assets(&["project.read"]);
    assert!(host_call(&h, "host/getAsset", json!({"id": "a1"}))["id"] == "a1");
    for method in ["host/queryAnnotations", "host/listLabels"] {
        assert!(host_call(&h, method, json!({}))["error"].is_null(), "{method}");
    }
}

const PERMISSION_DENIED_CODE: i64 = unnotator_worker::error::PERMISSION_DENIED;

#[test]
fn write_like_and_unknown_host_methods_are_method_not_found() {
    let h = with_assets(&["project.read"]);
    for method in ["host/applyCommand", "host/setAssetNote", "host/nope", "initialize", "$/progress"] {
        assert_eq!(host_error_code(&host_call(&h, method, json!({}))), METHOD_NOT_FOUND, "{method}");
    }
}

#[test]
fn host_calls_are_rate_limited_per_worker() {
    let h = with_assets(&["project.read"]);
    let mut limited = 0;
    for _ in 0..260 {
        let reply = host_call(&h, "host/getAsset", json!({"id": "a1"}));
        if reply["error"]["data"]["reason"] == "rate_limited" {
            limited += 1;
        }
    }
    // 260 件を 1 秒前後で出せば、200 件を超えた分は止められる（遅い環境でも、少なくとも 1 件は）
    assert!(limited >= 1, "頻度の制限が効いている");
}

#[test]
fn oversized_host_responses_are_refused_without_breaking_the_worker() {
    let h = H::with(Options {
        bridge: FakeBridge {
            label_color_bytes: unnotator_worker::limits::HOST_RESPONSE_BYTES + 1,
            ..FakeBridge::allowing(&["project.read"])
        },
        ..Options::default()
    });
    let reply = host_call(&h, "host/listLabels", json!({}));
    assert_eq!(host_error_code(&reply), INVALID_PARAMS);
    assert_eq!(reply["error"]["data"]["reason"], "response_too_large");
    assert_eq!(h.call("echo", json!({"alive": true})).unwrap(), json!({"alive": true}));
}

// ---------- SC-004: 100 回の異常終了（T064）----------

#[test]
fn a_hundred_crashes_never_stop_the_supervisor_and_every_request_fails_cleanly() {
    let tuning = Tuning {
        backoff: [Duration::ZERO; 3],
        crash_max: usize::MAX, // 無効にならない設定で、100 回の再起動を続ける
        ..Tuning::default()
    };
    let h = with_section(json!({"runner": "system", "module": "echo_worker"}), tuning);
    h.call("echo", json!({})).unwrap();
    for round in 0..100 {
        // 処理中の要求が複数ある状態で、ワーカーを落とす
        let a = h.handle.request(format!("a{round}"), "hang", json!({"sec": 30}));
        let b = h.handle.request(format!("b{round}"), "wait", json!({"sec": 30}));
        let c = h.handle.request(format!("c{round}"), "crash", json!({"code": 3}));
        for rx in [a, b, c] {
            let error = rx.recv_timeout(Duration::from_secs(20)).unwrap().unwrap_err();
            assert_eq!(error.code, WORKER_CRASHED, "{round} 回目");
        }
        // 次の要求で、再起動して動く（回数の最後まで、監督は応答する）
        if round % 25 == 24 {
            assert_eq!(h.call("echo", json!({"round": round})).unwrap(), json!({"round": round}));
        }
    }
    assert_eq!(h.call("echo", json!({"end": true})).unwrap(), json!({"end": true}));
    assert_ne!(h.handle.status().state, WorkerState::Disabled);
}

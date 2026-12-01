//! 状態機械の試験。T010（先に書く）。
//!
//! `data-model.md` の `WorkerState` の遷移表を、試験の側にもう 1 度書き下し、
//! 全部の組み合わせ（状態 × 事象）で、表にある遷移だけが通ることを確かめる（SC-010）。
#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use unnotator_worker::state::{ReasonCode, StateEvent, WorkerReason, WorkerState, transition};
use WorkerState::*;
use StateEvent::*;

/// 表（期待値）。ここに無い組み合わせは、すべて拒否される。
const TABLE: &[(WorkerState, StateEvent, WorkerState)] = &[
    (EnvMissing, SyncStarted, Syncing),
    (Syncing, SyncSucceeded, Stopped),
    (Syncing, SyncFailed, EnvFailed),
    (Stopped, SpawnStarted, Starting),
    (Starting, InitializeOk, Ready),
    (Starting, Died, Crashed),
    (Starting, StopRequested, Stopping),
    (Ready, RequestStarted, Busy),
    (Ready, Died, Crashed),
    (Ready, StopRequested, Stopping),
    (Ready, ForceKilled, Stopped),
    (Busy, RequestStarted, Busy),
    (Busy, AllRequestsDone, Ready),
    (Busy, Died, Crashed),
    (Busy, StopRequested, Stopping),
    (Busy, ForceKilled, Stopped),
    (Stopping, Exited, Stopped),
    (Crashed, SpawnStarted, Starting),
    (Crashed, TooManyCrashes, Disabled),
    (Crashed, StopRequested, Stopped),
    (EnvFailed, RetryRequested, Syncing),
    (Disabled, RetryRequested, Starting),
];

#[test]
fn every_state_and_event_pair_follows_the_table() {
    for &from in WorkerState::ALL {
        for &event in StateEvent::ALL {
            let expected = TABLE
                .iter()
                .find(|(f, e, _)| *f == from && *e == event)
                .map(|(_, _, to)| *to);
            let actual = transition(from, event);
            match (expected, actual) {
                (Some(to), Ok(got)) => assert_eq!(got, to, "{from:?} + {event:?}"),
                (None, Err(e)) => {
                    assert_eq!((e.from, e.event), (from, event), "拒否の中身")
                }
                (Some(to), Err(_)) => panic!("{from:?} + {event:?} は {to:?} へ行けるはず"),
                (None, Ok(got)) => panic!("{from:?} + {event:?} は拒否されるはず（{got:?} へ行った）"),
            }
        }
    }
}

#[test]
fn all_lists_are_complete() {
    assert_eq!(WorkerState::ALL.len(), 10);
    // 事象は、表に現れるものがすべて ALL にある
    for (_, event, _) in TABLE {
        assert!(StateEvent::ALL.contains(event), "{event:?} が ALL に無い");
    }
}

#[test]
fn env_failed_and_disabled_leave_only_by_retry() {
    for &from in &[EnvFailed, Disabled] {
        for &event in StateEvent::ALL {
            let ok = transition(from, event).is_ok();
            assert_eq!(ok, event == RetryRequested, "{from:?} + {event:?}");
        }
    }
}

#[test]
fn retry_goes_to_the_step_that_failed() {
    assert_eq!(transition(EnvFailed, RetryRequested), Ok(Syncing));
    assert_eq!(transition(Disabled, RetryRequested), Ok(Starting));
}

#[test]
fn reasons_serialize_as_code_and_detail_without_text() {
    let reason = WorkerReason::new(ReasonCode::EnvSyncFailed, json!({"exitCode": 2, "outputTail": "x"}));
    let v = serde_json::to_value(&reason).unwrap();
    assert_eq!(v, json!({"code": "env_sync_failed", "detail": {"exitCode": 2, "outputTail": "x"}}));
    // data-model.md の WorkerReason の表にあるコードだけ
    let codes = [
        (ReasonCode::UvNotFound, "uv_not_found"),
        (ReasonCode::PythonNotFound, "python_not_found"),
        (ReasonCode::PythonTooOld, "python_too_old"),
        (ReasonCode::EnvSyncFailed, "env_sync_failed"),
        (ReasonCode::EnvSyncCancelled, "env_sync_cancelled"),
        (ReasonCode::StartTimeout, "start_timeout"),
        (ReasonCode::ProtocolMismatch, "protocol_mismatch"),
        (ReasonCode::Crashed, "crashed"),
        (ReasonCode::TooManyCrashes, "too_many_crashes"),
        (ReasonCode::BadFrame, "bad_frame"),
        (ReasonCode::StartBlocked, "start_blocked"),
    ];
    for (code, name) in codes {
        assert_eq!(code.as_str(), name);
        assert_eq!(serde_json::to_value(code).unwrap(), json!(name));
    }
}

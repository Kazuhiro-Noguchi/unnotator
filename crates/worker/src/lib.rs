//! unnotator-worker: Python ワーカーの管理（環境・起動・通信・状態・停止）。Tauri に依存しない。

pub mod blob;
pub mod env;
pub mod error;
pub mod framing;
pub mod host_bridge;
pub mod limits;
pub mod log;
pub mod manager;
pub mod message;
pub mod process;
pub mod state;
pub mod supervisor;
pub mod walk;

/// ワーカーのプロトコル（TypeScript の型定義）。契約の正本をそのまま埋め込む。
pub const PROTOCOL_TS: &str = include_str!("../protocol/protocol.ts");

#[cfg(test)]
mod tests {
    use super::PROTOCOL_TS;

    #[test]
    fn protocol_ts_declares_version_1() {
        assert!(PROTOCOL_TS.contains("PROTOCOL_VERSION = 1"));
    }
}

//! 偽の `HostBridge`。権限は、許す権限の名前の集合で決める（実物は `gate` が決める）。

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;

use serde_json::{Map, Value};
use unnotator_worker::host_bridge::{BridgeError, HostBridge};
use unnotator_worker::message::{
    AnnotationRecord, AssetRef, GetAssetParams, LabelInfo, ListLabelsResult, QueryAnnotationsParams,
    QueryAnnotationsResult,
};

#[derive(Default)]
pub struct FakeBridge {
    /// 呼ばれた（拡張機能 ID, メソッド名）。
    pub calls: Mutex<Vec<(String, String)>>,
    /// 最後に受けた `queryAnnotations` の引数。
    pub last_query: Mutex<Option<QueryAnnotationsParams>>,
    pub allowed: Mutex<HashSet<String>>,
    pub assets: Mutex<HashMap<String, AssetRef>>,
    pub project_root: Mutex<Option<PathBuf>>,
    pub no_project: bool,
    pub internal_error: bool,
    /// `listLabels` が返す、1 つの色の文字列の大きさ（大きな応答の試験）。
    pub label_color_bytes: usize,
}

impl FakeBridge {
    pub fn allowing(permissions: &[&str]) -> Self {
        let bridge = Self::default();
        *bridge.allowed.lock().unwrap() = permissions.iter().map(|p| (*p).to_owned()).collect();
        bridge
    }

    pub fn with_asset(self, id: &str, path: &str) -> Self {
        self.assets.lock().unwrap().insert(
            id.to_owned(),
            AssetRef {
                id: id.to_owned(),
                path: path.to_owned(),
                media_type: Some("com.example.image/image".to_owned()),
                file_size: 3,
                mtime_ms: 1_700_000_000_000,
                metadata: Map::new(),
                item_key: None,
            },
        );
        self
    }

    pub fn call_count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }

    fn enter(&self, ext_id: &str, method: &str, permission: &str) -> Result<(), BridgeError> {
        self.calls
            .lock()
            .unwrap()
            .push((ext_id.to_owned(), method.to_owned()));
        if self.internal_error {
            return Err(BridgeError::Internal("boom".to_owned()));
        }
        if !self.allowed.lock().unwrap().contains(permission) {
            return Err(BridgeError::PermissionDenied(permission.to_owned()));
        }
        if self.no_project {
            return Err(BridgeError::NoProject);
        }
        Ok(())
    }
}

impl HostBridge for FakeBridge {
    fn resolve_asset(&self, ext_id: &str, params: GetAssetParams) -> Result<AssetRef, BridgeError> {
        self.get_asset(ext_id, params)
    }

    fn get_asset(&self, ext_id: &str, params: GetAssetParams) -> Result<AssetRef, BridgeError> {
        self.enter(ext_id, "host/getAsset", "assets.read")?;
        self.assets
            .lock()
            .unwrap()
            .get(&params.id)
            .cloned()
            .ok_or(BridgeError::NotFound(params.id))
    }

    fn query_annotations(
        &self,
        ext_id: &str,
        params: QueryAnnotationsParams,
    ) -> Result<QueryAnnotationsResult, BridgeError> {
        self.enter(ext_id, "host/queryAnnotations", "annotations.read")?;
        *self.last_query.lock().unwrap() = Some(params);
        Ok(QueryAnnotationsResult {
            annotations: Vec::<AnnotationRecord>::new(),
            total: 0,
        })
    }

    fn list_labels(&self, ext_id: &str) -> Result<ListLabelsResult, BridgeError> {
        self.enter(ext_id, "host/listLabels", "labels.read")?;
        Ok(ListLabelsResult {
            labels: vec![LabelInfo {
                id: "l1".to_owned(),
                name: "car".to_owned(),
                color: "#".repeat(self.label_color_bytes.max(1)),
                applies_to: Map::new(),
            }],
        })
    }

    fn project_root(&self) -> Option<PathBuf> {
        self.project_root.lock().unwrap().clone()
    }

    fn settings(&self, _ext_id: &str) -> Map<String, Value> {
        Map::new()
    }
}

//! ワーカーからコアへの問い合わせ（`host/*`）の、アプリ側の実装。
//!
//! 権限は、ワーカーを起動した拡張機能の ID で `gate`（`workerMethods` の表）を通して確かめ、
//! 既存の読み取りの問い合わせを呼ぶ。**ここから書き込みを呼ばない**（呼べる関数を持たせない。原則 III）。
//! 変換（`AssetRef`・`AnnotationRecord`・`LabelInfo`）は、DB にも Tauri にも触れない関数にして、試験する。

use std::collections::HashMap;
use std::path::PathBuf;

use serde_json::{Map, Value};
use tauri::{AppHandle, Manager};
use unnotator_core::query::ext::{ExtAnnotation, ExtAnnotationFilter, ExtAsset, ExtItem};
use unnotator_core::query::labels::LabelRow;
use unnotator_core::serve::AssetFile;
use unnotator_extensions::consent::ConsentStore;
use unnotator_extensions::gate::{self, GateError};
use unnotator_extensions::registry::Registry;
use unnotator_worker::host_bridge::{BridgeError, HostBridge};
use unnotator_worker::message::{
    AnnotationRecord, AssetRef, GetAssetParams, LabelInfo, ListLabelsResult, QueryAnnotationsParams,
    QueryAnnotationsResult,
};

use crate::extension_commands::ExtensionRuntime;
use crate::project_commands::{IpcError, ProjectState};

pub struct TauriBridge {
    app: AppHandle,
}

impl TauriBridge {
    pub fn new(app: AppHandle) -> Self {
        Self { app }
    }

    /// ワーカーを起動した拡張機能が、このメソッドを呼んでよいか。
    fn authorize(&self, ext_id: &str, method: &str) -> Result<(), BridgeError> {
        let rt = self
            .app
            .try_state::<ExtensionRuntime>()
            .ok_or_else(|| BridgeError::Internal("拡張機能の状態がありません".to_owned()))?;
        let registry = rt.registry();
        let consent = rt
            .consent_guard()
            .map_err(|e| BridgeError::Internal(e.message))?;
        authorize_worker_method(&registry, &consent, ext_id, method)
    }

    fn project(&self) -> Result<tauri::State<'_, ProjectState>, BridgeError> {
        self.app
            .try_state::<ProjectState>()
            .ok_or_else(|| BridgeError::Internal("プロジェクトの状態がありません".to_owned()))
    }
}

/// 権限の確認（純粋な関数）。拡張機能が無い・有効でない・宣言も同意も無いときは、拒否。
pub fn authorize_worker_method(
    registry: &Registry,
    consent: &ConsentStore,
    ext_id: &str,
    method: &str,
) -> Result<(), BridgeError> {
    let entry = registry
        .entry(ext_id)
        .ok_or_else(|| BridgeError::PermissionDenied("extension not found".to_owned()))?;
    gate::check_worker_method(consent, entry, method).map_err(|error| match error {
        GateError::Denied { permission } | GateError::NeedsConsent { permission, .. } => {
            BridgeError::PermissionDenied(permission)
        }
        other => BridgeError::PermissionDenied(other.to_string()),
    })
}

fn ipc_error(error: IpcError, what: &str) -> BridgeError {
    match error.code.as_str() {
        "not_open" => BridgeError::NoProject,
        "not_found" => BridgeError::NotFound(what.to_owned()),
        _ => BridgeError::Internal(error.message),
    }
}

/// JSON のテキストを、オブジェクトとして読む（壊れていれば空）。
fn object_of(json: &str) -> Map<String, Value> {
    match serde_json::from_str::<Value>(json) {
        Ok(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

/// メタ情報（拡張機能 ID ごとの名前空間を持つ）から、呼び出した拡張機能の分だけを取り出す。
/// ほかの拡張機能の名前空間は、見せない。
fn own_metadata(metadata_json: &str, ext_id: &str) -> Map<String, Value> {
    match object_of(metadata_json).remove(ext_id) {
        Some(Value::Object(map)) => map,
        _ => Map::new(),
    }
}

/// アセットの絶対パス（ルートに、`/` 区切りの相対パスを足す。OS の区切りにする）。
fn absolute_path(file: &AssetFile) -> String {
    let mut path = file.root.clone();
    for part in file.rel_path.split('/').filter(|p| !p.is_empty()) {
        path.push(part);
    }
    path.to_string_lossy().into_owned()
}

pub fn asset_ref(
    ext_id: &str,
    asset: &ExtAsset,
    file: &AssetFile,
    item: Option<&ExtItem>,
) -> AssetRef {
    let metadata_json = item.map_or(asset.metadata_json.as_str(), |i| i.metadata_json.as_str());
    AssetRef {
        id: asset.id.clone(),
        path: absolute_path(file),
        media_type: asset.media_type.clone(),
        file_size: file.size,
        mtime_ms: file.mtime_ms,
        metadata: own_metadata(metadata_json, ext_id),
        item_key: item.map(|i| i.item_key.clone()),
    }
}

pub fn annotation_record(a: ExtAnnotation, labels: &HashMap<String, String>) -> AnnotationRecord {
    AnnotationRecord {
        id: a.id,
        asset_id: a.asset_id,
        item_key: a.item_key,
        kind: a.annotation_type,
        type_version: a.type_version,
        // 媒体の意味は読まない。保存された JSON を、そのまま不透明な値として渡す
        selector: serde_json::from_str(&a.selector_json).unwrap_or(Value::Null),
        label_name: a.label_id.as_ref().and_then(|id| labels.get(id).cloned()),
        label_id: a.label_id,
        attributes: object_of(&a.attributes_json),
    }
}

pub fn label_info(label: LabelRow) -> LabelInfo {
    LabelInfo {
        id: label.id,
        name: label.name,
        color: label.color,
        applies_to: object_of(&label.applies_to_json),
    }
}

impl HostBridge for TauriBridge {
    fn resolve_asset(&self, ext_id: &str, params: GetAssetParams) -> Result<AssetRef, BridgeError> {
        // `$asset` の展開は、`host/getAsset` と同じ権限（`project.read`）
        self.get_asset(ext_id, params)
    }

    fn get_asset(&self, ext_id: &str, params: GetAssetParams) -> Result<AssetRef, BridgeError> {
        self.authorize(ext_id, "host/getAsset")?;
        let project = self.project()?;
        let id = params.id.clone();
        crate::project_commands::with_store(&project, |store| {
            let asset = store
                .ext_asset(&params.id)?
                .ok_or_else(|| unnotator_core::error::StoreError::NotFound(params.id.clone()))?;
            let item = match &params.item_key {
                Some(key) => Some(store.ext_item(&params.id, key)?.ok_or_else(|| {
                    unnotator_core::error::StoreError::NotFound(format!("{}:{key}", params.id))
                })?),
                None => None,
            };
            // リンク切れ・登録の無いルートは、実体が無い（`NotFound`）
            let file = store
                .asset_file(&params.id)
                .map_err(|_| unnotator_core::error::StoreError::NotFound(params.id.clone()))?;
            Ok(asset_ref(ext_id, &asset, &file, item.as_ref()))
        })
        .map_err(|e| ipc_error(e, &id))
    }

    fn query_annotations(
        &self,
        ext_id: &str,
        params: QueryAnnotationsParams,
    ) -> Result<QueryAnnotationsResult, BridgeError> {
        self.authorize(ext_id, "host/queryAnnotations")?;
        let project = self.project()?;
        let filter = ExtAnnotationFilter {
            asset_id: params.asset_id,
            item_key: params.item_key,
            types: params.types.unwrap_or_default(),
            label_ids: params.label_ids.unwrap_or_default(),
            ids: Vec::new(),
            limit: params.limit,
            offset: params.offset,
        };
        crate::project_commands::with_store(&project, |store| {
            let labels: HashMap<String, String> = store
                .list_labels()?
                .into_iter()
                .map(|l| (l.id, l.name))
                .collect();
            let rows = store.ext_annotations(&filter)?;
            let total = store.ext_annotations_total(&filter)?;
            Ok(QueryAnnotationsResult {
                annotations: rows.into_iter().map(|a| annotation_record(a, &labels)).collect(),
                total,
            })
        })
        .map_err(|e| ipc_error(e, "annotations"))
    }

    fn list_labels(&self, ext_id: &str) -> Result<ListLabelsResult, BridgeError> {
        self.authorize(ext_id, "host/listLabels")?;
        let project = self.project()?;
        let rows = crate::query_commands::labels(&project).map_err(|e| ipc_error(e, "labels"))?;
        Ok(ListLabelsResult {
            labels: rows.into_iter().map(label_info).collect(),
        })
    }

    fn project_root(&self) -> Option<PathBuf> {
        self.app.try_state::<ProjectState>().and_then(|state| state.folder())
    }

    fn settings(&self, ext_id: &str) -> Map<String, Value> {
        // マニフェストで宣言したキーの現在値（project の値が user の値より優先。`get` が層の順で決める）
        let (Some(rt), Some(project)) = (
            self.app.try_state::<ExtensionRuntime>(),
            self.app.try_state::<ProjectState>(),
        ) else {
            return Map::new();
        };
        let registry = rt.registry();
        let Some(entry) = registry.entry(ext_id) else {
            return Map::new();
        };
        crate::python_commands::declared_setting_keys(entry)
            .into_iter()
            .filter_map(|key| {
                let effective = crate::settings_commands::get(&project, &key).ok()?;
                let value = serde_json::from_str(&effective.value_json).ok()?;
                Some((key, value))
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use unnotator_core::command::Status;
    use unnotator_extensions::manifest::Manifest;
    use unnotator_extensions::registry::{Origin, RawExtension, RegistryInput};
    use unnotator_extensions::state::ExtensionsState;

    use super::*;

    const ID: &str = "com.example.det";

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("unno-bridge-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("一時フォルダを作れる");
        dir
    }

    fn registry(permissions: &[&str], disabled: bool) -> Registry {
        let manifest = json!({
            "id": ID, "version": "1.0.0",
            "engines": {"unnotator": "^0.0.1"}, "main": "dist/index.js", "contributes": {},
            "permissions": permissions,
        });
        let raw = RawExtension::new(
            temp("ext"),
            Origin::Installed,
            Manifest::from_value(manifest).expect("マニフェストを読める"),
        );
        let mut state = ExtensionsState::default();
        if disabled {
            state.set_disabled(ID, true);
        }
        Registry::build(RegistryInput { installed: &[raw], state: &state, app_api_version: "0.0.1" })
    }

    fn consented(dir: &std::path::Path, registry: &Registry, permissions: &[&str]) -> ConsentStore {
        let mut store = ConsentStore::open(&dir.join("permissions.json"));
        let entry = registry.entry(ID).expect("ある").clone();
        let list: Vec<String> = permissions.iter().map(|p| (*p).to_owned()).collect();
        store.grant(&entry, &list).expect("同意できる");
        store
    }

    #[test]
    fn every_host_read_method_needs_project_read() {
        let dir = temp("auth");
        let reg = registry(&["project.read", "project.write"], false);
        // project.write だけ同意した: 読み取りの 3 つはどれも拒否される
        let store = consented(&dir, &reg, &["project.write"]);
        for method in ["host/getAsset", "host/queryAnnotations", "host/listLabels"] {
            assert!(
                matches!(authorize_worker_method(&reg, &store, ID, method), Err(BridgeError::PermissionDenied(_))),
                "{method}"
            );
        }
        // project.read を同意すると、3 つとも通る
        let store = consented(&dir, &reg, &["project.read"]);
        for method in ["host/getAsset", "host/queryAnnotations", "host/listLabels"] {
            assert!(authorize_worker_method(&reg, &store, ID, method).is_ok(), "{method}");
        }
    }

    #[test]
    fn undeclared_unknown_disabled_and_write_like_methods_are_denied() {
        let dir = temp("deny");
        let undeclared = registry(&[], false);
        let store = ConsentStore::open(&dir.join("permissions.json"));
        assert!(matches!(
            authorize_worker_method(&undeclared, &store, ID, "host/getAsset"),
            Err(BridgeError::PermissionDenied(_))
        ));
        assert!(matches!(
            authorize_worker_method(&undeclared, &store, "com.example.none", "host/getAsset"),
            Err(BridgeError::PermissionDenied(_))
        ));
        let off = registry(&["project.read"], true);
        let store = consented(&dir, &off, &["project.read"]);
        assert!(matches!(
            authorize_worker_method(&off, &store, ID, "host/getAsset"),
            Err(BridgeError::PermissionDenied(_))
        ));
        let on = registry(&["project.read", "project.write"], false);
        let store = consented(&dir, &on, &["project.read", "project.write"]);
        for method in ["host/applyCommand", "host/createAnnotation", "annotations.create"] {
            assert!(
                matches!(authorize_worker_method(&on, &store, ID, method), Err(BridgeError::PermissionDenied(_))),
                "{method}: 書き込みの道は無い"
            );
        }
    }

    fn ext_asset(metadata: &str) -> ExtAsset {
        ExtAsset {
            id: "a1".into(),
            root_key: String::new(),
            rel_path: "images/001.jpg".into(),
            media_type: Some("com.example.image/image".into()),
            file_size: 3,
            mtime_ms: 1_700_000_000_000,
            status: Status::Todo,
            missing: false,
            metadata_json: metadata.into(),
            attributes_json: "{}".into(),
        }
    }

    #[test]
    fn asset_refs_carry_an_absolute_os_path_and_only_the_callers_metadata() {
        let file = AssetFile {
            root: PathBuf::from("/proj"),
            rel_path: "images/001.jpg".into(),
            size: 12,
            mtime_ms: 99,
        };
        let metadata = r#"{"com.example.det":{"width":1920},"com.example.other":{"secret":true}}"#;
        let r = asset_ref(ID, &ext_asset(metadata), &file, None);
        assert_eq!(PathBuf::from(&r.path), PathBuf::from("/proj").join("images").join("001.jpg"));
        assert_eq!(r.file_size, 12, "実体の大きさ");
        assert_eq!(r.mtime_ms, 99);
        assert_eq!(r.metadata.get("width"), Some(&json!(1920)));
        assert!(!r.metadata.contains_key("secret"), "ほかの拡張機能のメタ情報は見せない");
        assert!(r.item_key.is_none());
        // 壊れたメタ情報は、空として扱う
        assert!(asset_ref(ID, &ext_asset("not json"), &file, None).metadata.is_empty());
    }

    #[test]
    fn item_refs_use_the_items_metadata_and_key() {
        let file = AssetFile { root: PathBuf::from("/proj"), rel_path: "doc.pdf".into(), size: 1, mtime_ms: 1 };
        let item = ExtItem {
            id: "i1".into(),
            asset_id: "a1".into(),
            item_key: "page:3".into(),
            provider: "com.example.doc/pages".into(),
            status: Status::Todo,
            metadata_json: r#"{"com.example.det":{"page":3}}"#.into(),
            attributes_json: "{}".into(),
        };
        let r = asset_ref(ID, &ext_asset(r#"{"com.example.det":{"width":1}}"#), &file, Some(&item));
        assert_eq!(r.item_key.as_deref(), Some("page:3"));
        assert_eq!(r.metadata.get("page"), Some(&json!(3)));
        assert!(!r.metadata.contains_key("width"));
    }

    #[test]
    fn annotation_records_keep_the_selector_opaque_and_resolve_label_names() {
        let a = ExtAnnotation {
            id: "n1".into(),
            asset_id: "a1".into(),
            item_key: Some("page:3".into()),
            annotation_type: "com.example.rect/rect".into(),
            type_version: 2,
            selector_json: r#"{"x":1,"y":2}"#.into(),
            label_id: Some("l1".into()),
            attributes_json: r#"{"score":0.9}"#.into(),
            summary: "s".into(),
            z_order: 0,
            source: "com.example.det".into(),
            created_at: 1,
            updated_at: 2,
        };
        let labels = HashMap::from([("l1".to_owned(), "car".to_owned())]);
        let r = annotation_record(a.clone(), &labels);
        assert_eq!((r.kind.as_str(), r.type_version), ("com.example.rect/rect", 2));
        assert_eq!(r.selector, json!({"x": 1, "y": 2}));
        assert_eq!(r.label_name.as_deref(), Some("car"));
        assert_eq!(r.attributes.get("score"), Some(&json!(0.9)));
        assert_eq!(r.item_key.as_deref(), Some("page:3"));
        // ラベルが無い・壊れた JSON でも落ちない
        let broken = ExtAnnotation { label_id: None, selector_json: "{".into(), attributes_json: "[".into(), ..a };
        let r = annotation_record(broken, &labels);
        assert_eq!(r.selector, Value::Null);
        assert!(r.label_name.is_none() && r.attributes.is_empty());
    }

    #[test]
    fn label_infos_parse_applies_to() {
        let row = LabelRow {
            id: "l1".into(),
            name: "car".into(),
            name_i18n_json: "{}".into(),
            color: "#ff0000".into(),
            hotkey: Some(1),
            sort_order: 0,
            hidden: false,
            applies_to_json: r#"{"mediaTypes":["a/b"]}"#.into(),
        };
        let info = label_info(row);
        assert_eq!((info.id.as_str(), info.color.as_str()), ("l1", "#ff0000"));
        assert_eq!(info.applies_to.get("mediaTypes"), Some(&json!(["a/b"])));
    }

    #[test]
    fn ipc_errors_map_to_bridge_errors() {
        let e = |code: &str| IpcError { code: code.into(), message: "m".into() };
        assert_eq!(ipc_error(e("not_open"), "x"), BridgeError::NoProject);
        assert_eq!(ipc_error(e("not_found"), "a1"), BridgeError::NotFound("a1".into()));
        assert_eq!(ipc_error(e("io"), "x"), BridgeError::Internal("m".into()));
    }
}

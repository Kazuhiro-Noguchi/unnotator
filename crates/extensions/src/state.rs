//! `extensions-state.json`: 無効・固定した版・拡張子の上書き・開発者モード（data-model.md）。
//!
//! 利用者が手で書く `settings.json` とは別に、機械が書く運用の状態として持つ。
//! 知らないキーは保つ。書き込みは一時ファイル → 名前の置き換え。壊れていれば退避して既定値で始める。

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde_json::{Map, Value, json};
use unnotator_core::extensions_list::compare_versions;
use unnotator_core::fsio::{WriteStage, atomic_write};

use crate::error::ExtensionError;
use crate::names::QualifiedId;
use crate::paths::check_id;

const FORMAT_VERSION: u64 = 1;
const KNOWN_KEYS: &[&str] = &[
    "version",
    "disabled",
    "pins",
    "mediaOverrides",
    "devMode",
    "devFolders",
    "trustedFolders",
    "knownPublishers",
    "dismissedRecommendations",
];

/// 信頼したフォルダの上限（超えたら古いものから落とす）。
pub const MAX_TRUSTED_FOLDERS: usize = 1000;
/// 既知の発行元の上限。
pub const MAX_KNOWN_PUBLISHERS: usize = 500;
/// フォルダごとの、案内を閉じた拡張機能の上限。
pub const MAX_DISMISSED_PER_FOLDER: usize = 200;
/// 発行元の文字数（契約どおり 1〜64）。
pub const MAX_PUBLISHER_CHARS: usize = 64;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct ExtensionsState {
    disabled: BTreeSet<String>,
    pins: BTreeMap<String, String>,
    media_overrides: BTreeMap<String, String>,
    dev_mode: bool,
    dev_folders: Vec<PathBuf>,
    /// 信頼したフォルダ（保存された文字列のまま。古い順）。
    trusted_folders: Vec<String>,
    /// 導入を承認したことのある発行元（古い順）。
    known_publishers: Vec<String>,
    /// フォルダごとに、案内を閉じた拡張機能の ID（古い順）。
    dismissed: BTreeMap<String, Vec<String>>,
    /// 知らないキー（将来の版が書いたもの）。そのまま保つ。
    extra: Map<String, Value>,
}

impl ExtensionsState {
    /// 読み込む。ファイルが無ければ既定値。壊れていれば `.corrupt-<ms>` に退避して既定値。
    pub fn load(file: &Path) -> Self {
        let Ok(text) = std::fs::read_to_string(file) else {
            return Self::default();
        };
        match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => Self::from_map(map),
            _ => {
                quarantine(file);
                Self::default()
            }
        }
    }

    fn from_map(mut map: Map<String, Value>) -> Self {
        let strings = |v: Option<&Value>| -> Vec<String> {
            v.and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|x| x.as_str().map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default()
        };
        let string_map = |v: Option<&Value>| -> BTreeMap<String, String> {
            v.and_then(Value::as_object)
                .map(|m| {
                    m.iter()
                        .filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned())))
                        .collect()
                })
                .unwrap_or_default()
        };
        let state = Self {
            disabled: strings(map.get("disabled")).into_iter().collect(),
            pins: string_map(map.get("pins")),
            media_overrides: string_map(map.get("mediaOverrides")),
            dev_mode: map.get("devMode").and_then(Value::as_bool).unwrap_or(false),
            dev_folders: strings(map.get("devFolders"))
                .into_iter()
                .map(PathBuf::from)
                .collect(),
            trusted_folders: sanitize_folders(&strings(map.get("trustedFolders"))),
            known_publishers: sanitize_publishers(&strings(map.get("knownPublishers"))),
            dismissed: sanitize_dismissed(map.get("dismissedRecommendations")),
            extra: Map::new(),
        };
        for key in KNOWN_KEYS {
            map.remove(*key);
        }
        Self {
            extra: map,
            ..state
        }
    }

    fn to_value(&self) -> Value {
        let mut map = self.extra.clone();
        map.insert("version".to_owned(), json!(FORMAT_VERSION));
        map.insert("disabled".to_owned(), json!(self.disabled));
        map.insert("pins".to_owned(), json!(self.pins));
        map.insert("mediaOverrides".to_owned(), json!(self.media_overrides));
        map.insert("devMode".to_owned(), json!(self.dev_mode));
        map.insert(
            "devFolders".to_owned(),
            json!(
                self.dev_folders
                    .iter()
                    .map(|p| p.to_string_lossy().into_owned())
                    .collect::<Vec<_>>()
            ),
        );
        map.insert("trustedFolders".to_owned(), json!(self.trusted_folders));
        map.insert("knownPublishers".to_owned(), json!(self.known_publishers));
        map.insert("dismissedRecommendations".to_owned(), json!(self.dismissed));
        Value::Object(map)
    }

    pub fn save(&self, file: &Path) -> Result<(), ExtensionError> {
        self.save_with_stop(file, None)
    }

    /// `stop` の段階の直後で書き込みを打ち切る（テスト用）。
    #[doc(hidden)]
    pub fn save_with_stop(
        &self,
        file: &Path,
        stop: Option<WriteStage>,
    ) -> Result<(), ExtensionError> {
        let bytes = serde_json::to_vec_pretty(&self.to_value())?;
        atomic_write(file, &bytes, stop)?;
        Ok(())
    }

    // ---- 読み取り ----

    pub fn disabled(&self) -> &BTreeSet<String> {
        &self.disabled
    }

    pub fn pins(&self) -> &BTreeMap<String, String> {
        &self.pins
    }

    pub fn media_overrides(&self) -> &BTreeMap<String, String> {
        &self.media_overrides
    }

    pub fn dev_mode(&self) -> bool {
        self.dev_mode
    }

    /// 記録している開発中のフォルダ（開発者モードがオフでも返す）。
    pub fn dev_folders(&self) -> Vec<PathBuf> {
        self.dev_folders.clone()
    }

    /// 読み込み対象のフォルダ。開発者モードがオフなら空。
    pub fn active_dev_folders(&self) -> Vec<PathBuf> {
        if self.dev_mode {
            self.dev_folders.clone()
        } else {
            Vec::new()
        }
    }

    /// 信頼したフォルダ（保存された文字列。古い順）。
    pub fn trusted_folders(&self) -> &[String] {
        &self.trusted_folders
    }

    /// 保存された文字列との完全一致だけを見る。パスの正規化比較は `trust.rs` が行う。
    pub fn is_trusted_raw(&self, folder: &str) -> bool {
        self.trusted_folders.iter().any(|f| f == folder)
    }

    pub fn known_publishers(&self) -> &[String] {
        &self.known_publishers
    }

    /// `folder` で案内を閉じた拡張機能の ID。
    pub fn dismissed(&self, folder: &str) -> &[String] {
        self.dismissed.get(folder).map(Vec::as_slice).unwrap_or(&[])
    }

    // ---- 変更（メモリ上。`save` で書く） ----

    pub fn set_disabled(&mut self, id: &str, disabled: bool) {
        if disabled {
            self.disabled.insert(id.to_owned());
        } else {
            self.disabled.remove(id);
        }
    }

    /// 使う版を固定する。`None` で解除。版は `x.y.z` の形でなければならない。
    pub fn pin(&mut self, id: &str, version: Option<&str>) -> Result<(), ExtensionError> {
        match version {
            None => {
                self.pins.remove(id);
            }
            Some(v) => {
                if compare_versions(v, v).is_none() {
                    return Err(ExtensionError::Invalid(format!("版を読めません: {v:?}")));
                }
                self.pins.insert(id.to_owned(), v.to_owned());
            }
        }
        Ok(())
    }

    /// 拡張子（`txt`・`.TXT` どちらでも可）→ 完全な媒体種別 ID の上書き。`None` で解除。
    pub fn set_media_override(
        &mut self,
        extension: &str,
        media_type: Option<&str>,
    ) -> Result<(), ExtensionError> {
        let ext = normalize_extension(extension)?;
        match media_type {
            None => {
                self.media_overrides.remove(&ext);
            }
            Some(id) => {
                if QualifiedId::parse(id).is_none() {
                    return Err(ExtensionError::Invalid(format!(
                        "媒体種別 ID は `<拡張機能の ID>/<名前>` の形でなければなりません: {id:?}"
                    )));
                }
                self.media_overrides.insert(ext, id.to_owned());
            }
        }
        Ok(())
    }

    pub fn set_dev_mode(&mut self, on: bool) {
        self.dev_mode = on;
    }

    pub fn add_dev_folder(&mut self, folder: PathBuf) {
        if !self.dev_folders.contains(&folder) {
            self.dev_folders.push(folder);
        }
    }

    pub fn remove_dev_folder(&mut self, folder: &Path) {
        self.dev_folders.retain(|f| f != folder);
    }

    /// フォルダを信頼する。絶対パスでなければ拒む。上限を超えたら古いものから落とす。
    pub fn trust(&mut self, folder: &str) -> Result<(), ExtensionError> {
        if !is_absolute_path(folder) {
            return Err(ExtensionError::Invalid(format!(
                "信頼するフォルダは絶対パスでなければなりません: {folder:?}"
            )));
        }
        if !self.is_trusted_raw(folder) {
            self.trusted_folders.push(folder.to_owned());
            cap_oldest(&mut self.trusted_folders, MAX_TRUSTED_FOLDERS);
        }
        Ok(())
    }

    pub fn untrust(&mut self, folder: &str) {
        self.trusted_folders.retain(|f| f != folder);
    }

    /// 発行元を記録する（前後の空白を除く。1〜64 文字）。NFC は呼び出し側で済ませる。
    pub fn add_publisher(&mut self, publisher: &str) -> Result<(), ExtensionError> {
        let p = check_publisher(publisher)?;
        if !self.known_publishers.iter().any(|k| k == p) {
            self.known_publishers.push(p.to_owned());
            cap_oldest(&mut self.known_publishers, MAX_KNOWN_PUBLISHERS);
        }
        Ok(())
    }

    /// `folder` で、拡張機能 `id` の案内を閉じた（`true`）・戻した（`false`）ことを記録する。
    pub fn dismiss(
        &mut self,
        folder: &str,
        id: &str,
        dismissed: bool,
    ) -> Result<(), ExtensionError> {
        check_id(id)?;
        if folder.is_empty() {
            return Err(ExtensionError::Invalid("フォルダが空です".to_owned()));
        }
        if dismissed {
            let ids = self.dismissed.entry(folder.to_owned()).or_default();
            if !ids.iter().any(|i| i == id) {
                ids.push(id.to_owned());
                cap_oldest(ids, MAX_DISMISSED_PER_FOLDER);
            }
        } else if let Some(ids) = self.dismissed.get_mut(folder) {
            ids.retain(|i| i != id);
            if ids.is_empty() {
                self.dismissed.remove(folder);
            }
        }
        Ok(())
    }
}

fn is_absolute_path(path: &str) -> bool {
    // Windows の `C:\...`・UNC も、どの OS で読んでも絶対として扱う。
    let b = path.as_bytes();
    Path::new(path).is_absolute()
        || (b.len() >= 3
            && b[0].is_ascii_alphabetic()
            && b[1] == b':'
            && (b[2] == b'\\' || b[2] == b'/'))
        || path.starts_with("\\\\")
}

fn cap_oldest(list: &mut Vec<String>, max: usize) {
    if list.len() > max {
        list.drain(..list.len() - max);
    }
}

fn check_publisher(raw: &str) -> Result<&str, ExtensionError> {
    let p = raw.trim();
    let n = p.chars().count();
    if (1..=MAX_PUBLISHER_CHARS).contains(&n) {
        Ok(p)
    } else {
        Err(ExtensionError::Invalid(format!(
            "発行元は 1〜{MAX_PUBLISHER_CHARS} 文字でなければなりません: {raw:?}"
        )))
    }
}

fn push_unique(out: &mut Vec<String>, item: String) {
    if !out.contains(&item) {
        out.push(item);
    }
}

fn sanitize_folders(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for f in raw.iter().filter(|f| is_absolute_path(f)) {
        push_unique(&mut out, f.clone());
    }
    cap_oldest(&mut out, MAX_TRUSTED_FOLDERS);
    out
}

fn sanitize_publishers(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for p in raw {
        if let Ok(p) = check_publisher(p) {
            push_unique(&mut out, p.to_owned());
        }
    }
    cap_oldest(&mut out, MAX_KNOWN_PUBLISHERS);
    out
}

fn sanitize_dismissed(raw: Option<&Value>) -> BTreeMap<String, Vec<String>> {
    let mut out = BTreeMap::new();
    let Some(map) = raw.and_then(Value::as_object) else {
        return out;
    };
    for (folder, ids) in map {
        let mut list = Vec::new();
        for id in ids
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if check_id(id).is_ok() {
                push_unique(&mut list, id.to_owned());
            }
        }
        cap_oldest(&mut list, MAX_DISMISSED_PER_FOLDER);
        if !folder.is_empty() && !list.is_empty() {
            out.insert(folder.clone(), list);
        }
    }
    out
}

fn normalize_extension(raw: &str) -> Result<String, ExtensionError> {
    let lower = raw.trim().to_lowercase();
    let body = lower.trim_start_matches('.');
    let ok = !body.is_empty()
        && body.bytes().all(|b| {
            b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'_' || b == b'-'
        });
    if ok {
        Ok(format!(".{body}"))
    } else {
        Err(ExtensionError::Invalid(format!(
            "拡張子として使えません: {raw:?}"
        )))
    }
}

/// 壊れたファイルを、同じ場所に `.corrupt-<ms>` として退避する（上書きして失わないため）。
fn quarantine(file: &Path) {
    let ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let name = file
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let target = file.with_file_name(format!("{name}.corrupt-{ms}"));
    if let Err(e) = std::fs::rename(file, &target) {
        tracing::warn!("壊れた状態ファイルを退避できませんでした: {e}");
    }
}

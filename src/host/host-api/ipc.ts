// Host API が使う Rust の IPC の出入口（`ext_*`）。テストでは差し替える。
// 拡張機能 ID（`extId`）は、本体が枠の経路から決めて付ける。Rust 側が最終の門で、権限と `source` を固定する。
import { type Command, commands } from "../../ipc";
import type { PermissionVerdict } from "./permissions";

export type WorkStatusDto = "todo" | "in_progress" | "done" | "review";

export interface AssetDto {
  id: string;
  root_key: string;
  rel_path: string;
  media_type: string | null;
  file_size: number | null;
  mtime_ms: number | null;
  status: WorkStatusDto;
  missing: boolean;
  metadata_json: string;
  attributes_json: string;
}

export interface ItemDto {
  id: string;
  asset_id: string;
  item_key: string;
  provider: string;
  status: WorkStatusDto;
  metadata_json: string;
  attributes_json: string;
}

export interface AnnotationDto {
  id: string;
  asset_id: string;
  item_key: string | null;
  type: string;
  type_version: number;
  selector_json: string;
  label_id: string | null;
  attributes_json: string;
  summary: string;
  z_order: number;
  source: string;
  created_at: number | null;
  updated_at: number | null;
}

export interface AnnotationFilterDto {
  asset_id: string | null;
  item_key: string | null;
  types: string[];
  label_ids: string[];
  ids: string[];
  limit: number | null;
  offset: number | null;
}

export interface RelationDto {
  id: string;
  type: string;
  from_id: string;
  to_id: string;
  directed: boolean;
  label_id: string | null;
  attributes_json: string;
  source: string;
}

export interface RelationFilterDto {
  ids: string[];
  annotation_ids: string[];
  asset_id: string | null;
  types: string[];
}

export interface GroupDto {
  id: string;
  type: string;
  ordered: boolean;
  label_id: string | null;
  attributes_json: string;
  source: string;
  member_ids: string[];
}

export interface GroupFilterDto {
  ids: string[];
  annotation_ids: string[];
  asset_id: string | null;
  types: string[];
}

export interface LabelDto {
  id: string;
  name: string;
  name_i18n_json: string;
  color: string;
  hotkey: number | null;
  sort_order: number;
  hidden: boolean;
  applies_to_json: string;
}

export interface SchemaDto {
  scope: string;
  target: string;
  schema_json: string;
}

/** `apply_command` が返す変更の差分（`ChangeSet`）のうち、使う部分。 */
export interface ChangeSetDto {
  seq: number;
  origin: string;
  changes: { entity: string; id: string; kind: string }[];
  asset_ids: string[];
}

export interface HostIpc {
  checkPermission(
    extId: string,
    permission: string,
  ): Promise<PermissionVerdict>;
  consent(extId: string, permissions: string[]): Promise<void>;
  assetGet(extId: string, assetId: string): Promise<AssetDto | null>;
  /** ホストが検査のために読むアセット（拡張機能の権限とは別。`validate` に `Asset` を渡す）。 */
  internalAsset(assetId: string): Promise<AssetDto | null>;
  itemGet(
    extId: string,
    assetId: string,
    itemKey: string,
  ): Promise<ItemDto | null>;
  /** 範囲を読む。1 回の応答の大きさには、Rust 側の上限がある（続きは `offset` を進めて呼ぶ）。 */
  assetRead(
    extId: string,
    assetId: string,
    offset: number,
    length: number | null,
  ): Promise<number[]>;
  annotationsQuery(
    extId: string,
    filter: AnnotationFilterDto,
  ): Promise<AnnotationDto[]>;
  relationsQuery(
    extId: string,
    filter: RelationFilterDto,
  ): Promise<RelationDto[]>;
  groupsQuery(extId: string, filter: GroupFilterDto): Promise<GroupDto[]>;
  labelsList(extId: string): Promise<LabelDto[]>;
  schemasList(extId: string): Promise<SchemaDto[]>;
  /** 書き込みは `ext_apply_command` だけ。`source` は Rust 側で拡張機能 ID に固定される。 */
  applyCommand(extId: string, command: Command): Promise<ChangeSetDto>;
  storageGet(
    extId: string,
    scope: StorageScopeDto,
    key: string,
  ): Promise<string | null>;
  storageSet(
    extId: string,
    scope: StorageScopeDto,
    key: string,
    valueJson: string,
  ): Promise<void>;
  projectFileRead(extId: string, relPath: string): Promise<number[] | null>;
  projectFileWrite(
    extId: string,
    relPath: string,
    data: number[],
  ): Promise<void>;
  /**
   * Python ワーカーへの要求（Rust の `ext_python_request`）。`paramsJson`・結果は JSON のテキスト。
   * 失敗は `PythonError`（`code` は数。`protocol.ts` の `ErrorCodes`）で reject される。
   */
  pythonRequest(
    extId: string,
    method: string,
    paramsJson: string,
    requestKey: string,
  ): Promise<string>;
  /**
   * Python ワーカーが書いたブロブを、範囲で読む（Rust の `ext_python_read_blob`）。
   * 最後まで読む（`done`）と、ブロブは消える。
   */
  pythonReadBlob(
    extId: string,
    blobId: string,
    offset: number,
    length: number | null,
  ): Promise<{ bytes: number[]; done: boolean }>;
  /** Python 要求のキャンセル（Rust の `ext_python_cancel`）。終わった・存在しない鍵は、何もせず成功する。 */
  pythonCancel(extId: string, requestKey: string): Promise<void>;
  /**
   * 書き出しの一時の場所へ書く（Rust の `export_write_file`）。持ち主は、開いたときの拡張機能（Rust 側が保持する）。
   * `extId` は経路から決めたもの。Rust の IPC へ渡し、セッションの持ち主と突き合わせる（違えば `not_open`）。
   */
  exportWriteFile(
    extId: string,
    session: string,
    relPath: string,
    data: number[],
  ): Promise<void>;
  /**
   * 拡張機能が決めた相対パスへ、アセットとして書く（Rust の `import_write_asset`）。書き込み先は、利用者が選んだ追加先だけ。
   * 相対パスの最終の検査は Rust が行う。
   */
  importWriteAsset(
    extId: string,
    session: string,
    relPath: string,
    data: number[],
  ): Promise<void>;
  /** 取り込みの入力を読む（Rust の `import_read_file`）。`relPath` が `null` なら、ファイル形式の入力そのもの。 */
  importReadFile(
    extId: string,
    session: string,
    relPath: string | null,
  ): Promise<number[]>;
  /** 取り込みの作業場へコマンドを足す（Rust の `import_stage_append`）。 */
  importStageAppend(
    stage: string,
    commands: Command[],
  ): Promise<{ staged: number }>;
  log(extId: string, level: string, message: string): Promise<void>;
}

export interface StorageScopeDto {
  kind: "project" | "asset" | "item";
  id: string;
}

export const realHostIpc: HostIpc = {
  checkPermission: (extId, permission) =>
    commands.extensionCheckPermission(extId, permission),
  consent: async (extId, permissions) => {
    await commands.extensionConsent(extId, permissions);
  },
  assetGet: (extId, assetId) => commands.extAssetGet(extId, assetId),
  internalAsset: async (assetId) => {
    const row = await commands.assetGet(assetId);
    return row === null
      ? null
      : { ...row, metadata_json: "{}", attributes_json: "{}" };
  },
  itemGet: (extId, assetId, itemKey) =>
    commands.extItemGet(extId, assetId, itemKey),
  assetRead: (extId, assetId, offset, length) =>
    commands.extAssetRead(extId, assetId, offset, length),
  annotationsQuery: (extId, filter) =>
    commands.extAnnotationsQuery(extId, filter),
  relationsQuery: (extId, filter) => commands.extRelationsQuery(extId, filter),
  groupsQuery: (extId, filter) => commands.extGroupsQuery(extId, filter),
  labelsList: (extId) => commands.extLabelsList(extId),
  schemasList: (extId) => commands.extSchemasList(extId),
  applyCommand: (extId, command) => commands.extApplyCommand(extId, command),
  storageGet: (extId, scope, key) =>
    commands.extStorageGet(extId, scope.kind, scope.id, key),
  storageSet: async (extId, scope, key, valueJson) => {
    await commands.extStorageSet(extId, scope.kind, scope.id, key, valueJson);
  },
  projectFileRead: (extId, relPath) =>
    commands.extProjectFileRead(extId, relPath),
  projectFileWrite: async (extId, relPath, data) => {
    await commands.extProjectFileWrite(extId, relPath, data);
  },
  pythonRequest: (extId, method, paramsJson, requestKey) =>
    commands.extPythonRequest(extId, method, paramsJson, requestKey),
  pythonReadBlob: (extId, blobId, offset, length) =>
    commands.extPythonReadBlob(extId, blobId, offset, length),
  pythonCancel: async (extId, requestKey) => {
    await commands.extPythonCancel(extId, requestKey);
  },
  exportWriteFile: async (extId, session, relPath, data) => {
    await commands.exportWriteFile(extId, session, relPath, data);
  },
  importWriteAsset: async (extId, session, relPath, data) => {
    await commands.importWriteAsset(extId, session, relPath, data);
  },
  importReadFile: (extId, session, relPath) =>
    commands.importReadFile(extId, session, relPath),
  importStageAppend: (stage, cmds) => commands.importStageAppend(stage, cmds),
  log: async (extId, level, message) => {
    await commands.extLog(extId, level, message);
  },
};

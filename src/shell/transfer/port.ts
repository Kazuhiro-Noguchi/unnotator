// 書き出し・取り込みの画面・ストアが `src/ipc` を使う唯一の入口（012。scripts/check-deps.mjs が検査する）。
// 画面・ストアは、ここの `TransferPort` だけに依存する。型は `src/ipc/bindings.ts`（生成物）から読む。

import { commands, events } from "../../ipc";
import type {
  AddConflict,
  AssetAddDone,
  AssetAddPlan,
  ChangeSet,
  Command_Deserialize,
  ExportOutput,
  ImportInput,
  ResolvedScope,
  TransferScope_Deserialize,
  TypeCount,
} from "../../ipc/bindings";

export type {
  AddConflict,
  AssetAddDone,
  AssetAddPlan,
  ChangeSet,
  ExportOutput,
  ImportInput,
  ResolvedScope,
  TypeCount,
};

/** アセットの追加の進み具合。 */
export type AssetAddProgress = {
  filesDone: number;
  bytesDone: number;
  current: string;
};

/** アセットの追加（本体の機能）。`dest` はプロジェクトのフォルダからの相対（空ならフォルダ直下）。 */
export type AssetAddPort = {
  plan(sources: string[], dest: string): Promise<AssetAddPlan>;
  run(
    sources: string[],
    dest: string,
    conflict: AddConflict,
    confirmOverwrite: boolean,
  ): Promise<AssetAddDone>;
  cancel(): Promise<void>;
  onProgress(handler: (progress: AssetAddProgress) => void): Unlisten;
};

/** 実体。IPC に結ぶ。 */
export function createAssetAddPort(): AssetAddPort {
  return {
    plan: (sources, dest) => commands.assetAddPlan(sources, dest),
    run: (sources, dest, conflict, confirmOverwrite) =>
      commands.assetAddRun(sources, dest, conflict, confirmOverwrite),
    cancel: () => commands.assetAddCancel(),
    onProgress: (handler) => {
      const off = events.assetAddProgressEvent.listen((event) =>
        handler({
          filesDone: event.payload.files_done,
          bytesDone: event.payload.bytes_done ?? 0,
          current: event.payload.current,
        }),
      );
      return () => void off.then((fn) => fn());
    },
  };
}

/** 書き出しの対象（`transfer_resolve_scope` / `transfer_type_counts` の引数）。 */
export type TransferScope = TransferScope_Deserialize;

/** 取り込みの作業場へ送るコマンド。 */
export type StagedCommand = Command_Deserialize;

/** 編集の抑止の変化（`transfer://lock`）。取り込みの作業場を持つあいだ、`locked`。 */
export type TransferLockEvent = { locked: boolean; owner: string | null };

/** 解除関数。 */
export type Unlisten = () => void;

/**
 * 失敗（`IpcError`）の `message` は JSON のテキスト `{ message, reason }`。`reason` が理由コード
 * （`import_in_progress`・`staging_limit`・`size_limit`・`path_rejected:<理由>`・`exists`・`permission_denied`・
 * `not_open`・`not_implemented`…）。
 */
export type TransferFailure = { message: string; reason?: string };

/** 失敗の `message` を読む。JSON でなければ、全体を説明として返す。 */
export function parseTransferFailure(message: string): TransferFailure {
  try {
    const value: unknown = JSON.parse(message);
    if (value !== null && typeof value === "object" && "message" in value) {
      return value as TransferFailure;
    }
  } catch {
    // JSON でない（古い形式・内部エラー）
  }
  return { message };
}

export type TransferPort = {
  // 書き出しの対象（読み取り専用）
  resolveScope(scope: TransferScope): Promise<ResolvedScope>;
  typeCounts(scope: TransferScope): Promise<TypeCount[]>;
  // 書き出しのセッション（`fs.export`）。`extId` は、ホストが経路から決めたもの。
  exportOpen(
    extId: string,
    porterId: string,
    location: string,
    output: ExportOutput,
    overwriteConfirmed: boolean,
  ): Promise<{ session: string }>;
  exportWriteFile(
    extId: string,
    session: string,
    relPath: string,
    bytes: Uint8Array,
  ): Promise<void>;
  exportFinish(
    extId: string,
    session: string,
  ): Promise<{ files: number; bytes: number }>;
  exportAbort(extId: string, session: string): Promise<void>;
  // 取り込みの作業場（`project.write`。transaction）
  importStageBegin(extId: string, label: string): Promise<{ stage: string }>;
  importStageAppend(
    stage: string,
    commands: StagedCommand[],
  ): Promise<{ staged: number }>;
  importStageCommit(stage: string): Promise<ChangeSet>;
  importStageAbort(stage: string): Promise<void>;
  // 取り込みの入力（`fs.import`。Rust 側の中身は T039 で入る）
  importOpen(
    extId: string,
    porterId: string,
    location: string,
    input: ImportInput,
  ): Promise<{ session: string; entries: string[] }>;
  importReadFile(
    extId: string,
    session: string,
    relPath?: string,
  ): Promise<Uint8Array>;
  importClose(extId: string, session: string): Promise<void>;
  // 拡張機能による「アセットの追加」（`assets.write`）。入力のセッションに、追加先と同名の扱いを結ぶ。
  importAssetsAttach(
    extId: string,
    session: string,
    dest: string,
    conflict: AddConflict,
  ): Promise<void>;
  /** 書いたものだけを走査して登録し、件数を返す。 */
  importAssetsFinish(extId: string, session: string): Promise<AssetAddDone>;
  // イベント
  onLock(handler: (event: TransferLockEvent) => void): Unlisten;
};

/** 実体。IPC に結ぶ。 */
export function createTransferPort(): TransferPort {
  return {
    resolveScope: (scope) => commands.transferResolveScope(scope),
    typeCounts: (scope) => commands.transferTypeCounts(scope),
    exportOpen: (extId, porterId, location, output, overwriteConfirmed) =>
      commands.exportOpen(
        extId,
        porterId,
        location,
        output,
        overwriteConfirmed,
      ),
    exportWriteFile: async (extId, session, relPath, bytes) => {
      await commands.exportWriteFile(
        extId,
        session,
        relPath,
        Array.from(bytes),
      );
    },
    exportFinish: async (extId, session) => {
      const done = await commands.exportFinish(extId, session);
      // f64 の非有限値は null になる（実際には来ない）
      return { files: done.files, bytes: done.bytes ?? 0 };
    },
    exportAbort: async (extId, session) => {
      await commands.exportAbort(extId, session);
    },
    importStageBegin: (extId, label) => commands.importStageBegin(extId, label),
    importStageAppend: (stage, cmds) => commands.importStageAppend(stage, cmds),
    importStageCommit: (stage) => commands.importStageCommit(stage),
    importStageAbort: async (stage) => {
      await commands.importStageAbort(stage);
    },
    importOpen: (extId, porterId, location, input) =>
      commands.importOpen(extId, porterId, location, input),
    importReadFile: async (extId, session, relPath) =>
      Uint8Array.from(
        await commands.importReadFile(extId, session, relPath ?? null),
      ),
    importClose: async (extId, session) => {
      await commands.importClose(extId, session);
    },
    importAssetsAttach: async (extId, session, dest, conflict) => {
      await commands.importAssetsAttach(extId, session, dest, conflict);
    },
    importAssetsFinish: (extId, session) =>
      commands.importAssetsFinish(extId, session),
    onLock: (handler) => {
      const off = events.transferLock.listen((event) =>
        handler({
          locked: event.payload.locked,
          owner: event.payload.owner ?? null,
        }),
      );
      return () => void off.then((fn) => fn());
    },
  };
}

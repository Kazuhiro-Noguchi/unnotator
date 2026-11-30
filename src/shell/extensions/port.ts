// 拡張機能の画面・ストアが `src/ipc` を使う唯一の入口（011）。
// 画面・ストアは、ここの `ExtensionsPort` だけに依存する（scripts/check-deps.mjs が検査する）。
// まだ無い IPC は、型だけ宣言し、本物の実装では `not yet available` で拒否する。後続のタスクが結ぶ。

import type {
  DevModeDto,
  ExtensionCheck,
  ExtensionDetailDto,
  ExtensionEntryDto,
  ExtensionsChanged,
  InstalledExtension,
  InstallOutcomeDto,
  PermissionStateDto,
  PermissionsChanged,
  ProblemDto,
} from "../../ipc";
import { commands, events } from "../../ipc";
import type {
  ExtensionOutputEvent,
  InspectedPermissionDto,
  PackageSummaryDto_Serialize,
  PermissionRiskDto,
  PythonJobEvent,
  PythonProgressEvent,
  PythonStateEvent,
  TrustStatusDto,
  WorkerStatusDto,
} from "../../ipc/bindings";

/** 権限の危険度。Rust の表（`strong_permissions()`）が決める。 */
export type PermissionRisk = PermissionRiskDto;

/** 導入前の検査で見える権限の 1 件。 */
export type PermissionInfo = InspectedPermissionDto;

/** `extension_inspect` の結果（data-model.md の `PackageSummary`。導入しない）。 */
export type PackageSummary = PackageSummaryDto_Serialize;

/**
 * 導入・検査の失敗（`IpcError`）の `message` は JSON のテキスト。
 * `{ message: 説明, ...分類ごとの詳細 }`（`manifest_invalid` は `pointer`・`problems`、`engine_mismatch` は `required`・`current`、
 * `id_reserved` は `id`）。`code` は `invalid_package`・`manifest_invalid`・`engine_mismatch`・`id_reserved`・`io_failed`・
 * `changed_since_inspect`（US2 で `publisher_unconfirmed`）。
 */
export type InstallFailureDetail = {
  message: string;
  pointer?: string;
  problems?: { pointer: string; message: string }[];
  required?: string;
  current?: string;
  id?: string;
};

/** 失敗の `message` を読む。JSON でなければ、全体を説明として返す。 */
export function parseInstallFailure(message: string): InstallFailureDetail {
  try {
    const value: unknown = JSON.parse(message);
    if (value !== null && typeof value === "object" && "message" in value) {
      return value as InstallFailureDetail;
    }
  } catch {
    // JSON でない（古い形式・内部エラー）
  }
  return { message };
}

/** `trust_status` の結果。 */
export type TrustStatus = TrustStatusDto;

/** 拡張機能の出力の 1 行。 */
export type OutputLine = { at_ms: number; level: string; text: string };

/** 解除関数。 */
export type Unlisten = () => void;

export type ExtensionsPort = {
  // 一覧・詳細・問題
  list(language: string | null): Promise<ExtensionEntryDto[]>;
  get(id: string, language: string | null): Promise<ExtensionDetailDto>;
  problems(): Promise<ProblemDto[]>;
  // 導入・検査・削除
  /** 導入前の検査（読み取り専用）。`language` は表示名・説明の翻訳に使う。 */
  inspect(path: string, language?: string | null): Promise<PackageSummary>;
  install(
    path: string,
    expectedDigest: string,
    confirmedPublisher: boolean,
  ): Promise<InstallOutcomeDto>;
  remove(
    id: string,
    version: string | null,
    removePythonEnv: boolean,
  ): Promise<void>;
  /** 無効にしたとき、Python 環境を消せたか（`envRemoved`）。有効にしたときは常に偽。 */
  setEnabled(id: string, enabled: boolean): Promise<{ envRemoved: boolean }>;
  // 権限
  permissions(id: string): Promise<PermissionStateDto>;
  consent(id: string, permissions: string[]): Promise<void>;
  revoke(id: string, permissions: string[]): Promise<void>;
  // 推奨
  checkRecommended(installed: InstalledExtension[]): Promise<ExtensionCheck>;
  recommendationsDismissed(folder: string): Promise<string[]>;
  recommendationsDismiss(
    folder: string,
    id: string,
    dismissed: boolean,
  ): Promise<void>;
  // 信頼
  trustStatus(folder: string): Promise<TrustStatus>;
  trustSet(folder: string, trusted: boolean): Promise<void>;
  trustList(): Promise<string[]>;
  // 開発者モード
  devModeGet(): Promise<DevModeDto>;
  devModeSet(enabled: boolean): Promise<void>;
  devModeAddFolder(path: string): Promise<void>;
  devModeRemoveFolder(path: string): Promise<void>;
  // 出力・ジョブ・Python
  outputTail(extId: string, maxLines: number | null): Promise<OutputLine[]>;
  pythonState(): Promise<WorkerStatusDto[]>;
  pythonRetry(extId: string): Promise<void>;
  pythonStop(extId: string): Promise<void>;
  pythonLogTail(extId: string, maxBytes: number | null): Promise<string>;
  pythonSetPolicy(denyAll: boolean): Promise<void>;
  cancelJob(extId: string, requestKey: string): Promise<void>;
  // イベント
  onExtensionsChanged(handler: (e: ExtensionsChanged) => void): Unlisten;
  onPermissionsChanged(handler: (e: PermissionsChanged) => void): Unlisten;
  onPythonState(handler: (e: PythonStateEvent) => void): Unlisten;
  onPythonJob(handler: (e: PythonJobEvent) => void): Unlisten;
  onPythonProgress(handler: (e: PythonProgressEvent) => void): Unlisten;
  /** 拡張機能の出力が増えた（Rust 側で 100 ms にまとめてある）。 */
  onOutput(handler: (e: ExtensionOutputEvent) => void): Unlisten;
};

function listen<T>(
  source: {
    listen(handler: (event: { payload: T }) => void): Promise<() => void>;
  },
  handler: (payload: T) => void,
): Unlisten {
  const off = source.listen((event) => handler(event.payload));
  return () => void off.then((fn) => fn());
}

/** 実体。既存の IPC に結ぶ。新しい IPC は後続のタスクが結ぶ。 */
export function createPort(): ExtensionsPort {
  return {
    list: (language) => commands.extensionList(language),
    get: (id, language) => commands.extensionGet(id, language),
    problems: () => commands.extensionProblems(),
    inspect: (path, language) =>
      commands.extensionInspect(path, language ?? null),
    install: (path, expectedDigest, confirmedPublisher) =>
      commands.extensionInstall(path, expectedDigest, confirmedPublisher),
    remove: async (id, version, removePythonEnv) => {
      await commands.extensionRemove(id, version, removePythonEnv);
    },
    setEnabled: async (id, enabled) => {
      const out = await commands.extensionSetEnabled(id, enabled);
      return { envRemoved: out.env_removed };
    },
    permissions: (id) => commands.extensionPermissions(id),
    consent: async (id, permissions) => {
      await commands.extensionConsent(id, permissions);
    },
    revoke: async (id, permissions) => {
      await commands.extensionRevoke(id, permissions);
    },
    checkRecommended: (installed) => commands.extensionsCheck(installed),
    recommendationsDismissed: (folder) =>
      commands.recommendationsDismissed(folder),
    recommendationsDismiss: async (folder, id, dismissed) => {
      await commands.recommendationsDismiss(folder, id, dismissed);
    },
    trustStatus: (folder) => commands.trustStatus(folder),
    trustSet: async (folder, trusted) => {
      await commands.trustSet(folder, trusted);
    },
    trustList: () => commands.trustList(),
    devModeGet: () => commands.devmodeGet(),
    devModeSet: async (enabled) => {
      await commands.devmodeSet(enabled);
    },
    devModeAddFolder: async (path) => {
      await commands.devmodeAddFolder(path);
    },
    devModeRemoveFolder: async (path) => {
      await commands.devmodeRemoveFolder(path);
    },
    outputTail: async (extId, maxLines) =>
      (await commands.extOutputTail(extId, maxLines)).map((l) => ({
        ...l,
        at_ms: l.at_ms ?? 0, // f64 の非有限値は null になる（実際には来ない）
      })),
    pythonState: () => commands.pythonState(),
    pythonRetry: (extId) => commands.pythonRetry(extId),
    pythonStop: (extId) => commands.pythonStop(extId),
    pythonLogTail: (extId, maxBytes) => commands.pythonLogTail(extId, maxBytes),
    pythonSetPolicy: (denyAll) => commands.pythonSetPolicy(denyAll),
    cancelJob: (extId, requestKey) =>
      commands.pythonCancelJob(extId, requestKey),
    onExtensionsChanged: (h) => listen(events.extensionsChanged, h),
    onPermissionsChanged: (h) => listen(events.permissionsChanged, h),
    onPythonState: (h) => listen(events.pythonStateEvent, h),
    onPythonJob: (h) => listen(events.pythonJobEvent, h),
    onPythonProgress: (h) => listen(events.pythonProgressEvent, h),
    onOutput: (h) => listen(events.extensionOutputEvent, h),
  };
}

// ---- テスト用の偽の実装 ----

export type PortCall = { name: string; args: unknown[] };

type EventName =
  | "extensionsChanged"
  | "permissionsChanged"
  | "pythonState"
  | "pythonJob"
  | "pythonProgress"
  | "output";

type EventPayloads = {
  extensionsChanged: ExtensionsChanged;
  permissionsChanged: PermissionsChanged;
  pythonState: PythonStateEvent;
  pythonJob: PythonJobEvent;
  pythonProgress: PythonProgressEvent;
  output: ExtensionOutputEvent;
};

export type FakePort = {
  port: ExtensionsPort;
  /** 呼び出しの記録（関数名と引数。購読は含めない）。 */
  calls: PortCall[];
  /** 購読している関数へイベントを送る。 */
  emit<K extends EventName>(name: K, payload: EventPayloads[K]): void;
};

const NO_PROBLEM_DEFAULTS = {
  list: async () => [],
  problems: async () => [],
  remove: async () => {},
  setEnabled: async () => ({ envRemoved: false }),
  consent: async () => {},
  revoke: async () => {},
  recommendationsDismissed: async () => [],
  recommendationsDismiss: async () => {},
  trustStatus: async () => ({ trusted: false, installed_count: 0 }),
  trustSet: async () => {},
  trustList: async () => [],
  devModeSet: async () => {},
  devModeAddFolder: async () => {},
  devModeRemoveFolder: async () => {},
  outputTail: async () => [],
  pythonState: async () => [],
  pythonRetry: async () => {},
  pythonStop: async () => {},
  pythonLogTail: async () => "",
  pythonSetPolicy: async () => {},
  cancelJob: async () => {},
} satisfies Partial<ExtensionsPort>;

type Handler = (payload: never) => void;

/**
 * 呼び出しを記録し、`overrides` で応答を差し込める偽の port。
 * 既定の応答は空の結果。詳細・検査・導入など中身が要るものは、`overrides` で差し込む（無ければ拒否する）。
 */
export function createFakePort(
  overrides: Partial<ExtensionsPort> = {},
): FakePort {
  const calls: PortCall[] = [];
  const listeners = new Map<EventName, Set<Handler>>();
  const defaults: Partial<ExtensionsPort> = NO_PROBLEM_DEFAULTS;
  const table: Record<string, unknown> = { ...defaults, ...overrides };

  const fn =
    (name: string) =>
    (...args: unknown[]): Promise<unknown> => {
      calls.push({ name, args });
      const impl = table[name];
      if (typeof impl !== "function") {
        return Promise.reject(new Error(`${name}: no fake response`));
      }
      return Promise.resolve(impl(...args));
    };
  const sub =
    (name: EventName) =>
    (handler: Handler): Unlisten => {
      const set = listeners.get(name) ?? new Set<Handler>();
      set.add(handler);
      listeners.set(name, set);
      return () => void set.delete(handler);
    };

  const callNames = [
    "list",
    "get",
    "problems",
    "inspect",
    "install",
    "remove",
    "setEnabled",
    "permissions",
    "consent",
    "revoke",
    "checkRecommended",
    "recommendationsDismissed",
    "recommendationsDismiss",
    "trustStatus",
    "trustSet",
    "trustList",
    "devModeGet",
    "devModeSet",
    "devModeAddFolder",
    "devModeRemoveFolder",
    "outputTail",
    "pythonState",
    "pythonRetry",
    "pythonStop",
    "pythonLogTail",
    "pythonSetPolicy",
    "cancelJob",
  ] as const;
  const port: Record<string, unknown> = {};
  for (const name of callNames) port[name] = fn(name);
  port.onExtensionsChanged = sub("extensionsChanged");
  port.onPermissionsChanged = sub("permissionsChanged");
  port.onPythonState = sub("pythonState");
  port.onPythonJob = sub("pythonJob");
  port.onPythonProgress = sub("pythonProgress");
  port.onOutput = sub("output");

  return {
    port: port as ExtensionsPort,
    calls,
    emit(name, payload) {
      for (const h of listeners.get(name) ?? [])
        (h as (p: unknown) => void)(payload);
    },
  };
}

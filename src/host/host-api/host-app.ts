// Host API の本体（アプリで 1 つ）。権限の門・各部の実装・本体の状態の写しを束ねる。
// `instance.ts` が、拡張機能ホスト（`createExtensionHost`）の `handle` などに結ぶ。
import { Registrations } from "../activation";
import { createApiBroker } from "../api-proxy";
import type { HostRequest } from "../channel";
import type { Frame } from "../frames";
import {
  createHostSelection,
  type HostSelection,
  type SelectionPort,
} from "../selection";
import { createSuggestionStore, type SuggestionStore } from "../suggestions";
import { createHostApi, type HostApi } from "./api";
import type { Handlers, ShellPort } from "./api-types";
import { type ChangeBridge, createChangeBridge } from "./events";
import type { HostIpc } from "./ipc";
import type { ManifestIndex } from "./manifests";
import { createMirrorFeed } from "./mirror-feed";
import {
  type ConsentPrompt,
  createPermissionGate,
  type PermissionGate,
} from "./permissions";
import {
  createPythonProgressBridge,
  type PythonProgressBridge,
} from "./python-progress";
import { createHostState, type HostState, MIRROR_KEYS } from "./state";
import { createTypeChecks } from "./type-checks";

export interface HostAppDeps {
  ipc: HostIpc;
  manifests: ManifestIndex;
  locale(): string;
  /** ダイアログに出す名前。 */
  nameOf(extId: string): string;
  /** ホストが描く権限のダイアログ。 */
  ask(prompt: ConsentPrompt & { name: string }): Promise<boolean>;
  /** 設定の現在の値（有効な値。無ければ `undefined`）。 */
  readSetting(key: string): Promise<unknown>;
  /** 種別を定義した拡張機能の裏の枠（必要なら有効化する）。得られなければ `undefined`。 */
  background?(
    extId: string,
  ): Promise<{ call(m: string, a: unknown): Promise<unknown> } | undefined>;
  /** 拡張機能ごとの登録（止めたとき、まとめて取り消す）。`ActivationManager` のものを渡す。 */
  registrations?: () => Registrations;
  /** 選択の持ち主（シェルの選択）と、アノテーションが存在するかの問い合わせ（FR-024）。 */
  selection?: {
    port: SelectionPort;
    exists(ids: string[]): Promise<ReadonlySet<string>>;
  };
  /** シェル（画面）側の受け口。無ければ何もしない（テスト用）。 */
  shell?: ShellPort;
  /** 各部の実装（write・events・misc など）。 */
  handlers?: (app: HostApp) => Handlers[];
}

export interface HostApp {
  readonly state: HostState;
  /** 変更の通知（シェルの購読者と枠の両方へ）。 */
  readonly changes: ChangeBridge;
  /** Python ワーカーの進捗を、要求の持ち主の枠へ届ける。 */
  readonly pythonProgress: PythonProgressBridge;
  readonly gate: PermissionGate;
  /** 候補（仮の状態。FR-025〜027）。 */
  readonly suggestions: SuggestionStore;
  /** 選択（持ち主はシェル）。`selection` を渡さなければ `undefined`。 */
  readonly selection: HostSelection | undefined;
  readonly api: HostApi;
  readonly deps: HostAppDeps;
  handle(request: HostRequest): Promise<unknown>;
  mirrorInit(extId: string): Promise<Record<string, unknown>>;
  onFrameCreate(frame: Frame): void;
  onFrameRemove(frame: Frame): void;
  onLog(extId: string, value: unknown): void;
  /** 宣言された設定のキーを読み直して、写しに反映する。 */
  refreshSettings(): Promise<void>;
}

const LOG_LEVELS = new Set(["debug", "info", "warn", "error"]);
/** `host.log` 1 件の文字数の上限。 */
export const MAX_LOG_CHARS = 2000;

const IDLE_SHELL: ShellPort = {
  notify: () => {},
  confirm: async () => false,
  setStatusBarItem: () => {},
  showView: () => {},
  setContext: () => {},
  provideCommand: () => ({ dispose() {} }),
  executeCommand: async () => ({ ok: false, reason: "unknown" }),
};

export function createHostApp(deps: HostAppDeps): HostApp {
  const state = createHostState();
  const gate = createPermissionGate({
    checkPermission: (extId, permission) =>
      deps.ipc.checkPermission(extId, permission),
    consent: (extId, permissions) => deps.ipc.consent(extId, permissions),
    ask: (prompt) => deps.ask({ ...prompt, name: deps.nameOf(prompt.extId) }),
    // 許可で見えるようになる値（選択済みのアセットなど）を、開いている枠へ送り直す。
    onGranted: (extId) => resyncMirror(extId),
  });
  const allowed = async (extId: string, permission: string) => {
    try {
      return (
        (await deps.ipc.checkPermission(extId, permission)).verdict ===
        "allowed"
      );
    } catch {
      return false;
    }
  };
  const feed = createMirrorFeed({
    state,
    allowed,
    declaredSettings: (extId) => deps.manifests.get(extId)?.settingKeys ?? [],
  });

  const changes = createChangeBridge({ allowed });
  const pythonProgress = createPythonProgressBridge();
  const suggestions = createSuggestionStore({
    apply: async (source, command) => {
      const set = await deps.ipc.applyCommand(source, command);
      changes.noteLabel(set.seq, "accept_suggestions");
    },
  });
  const selection =
    deps.selection === undefined
      ? undefined
      : createHostSelection({
          selection: deps.selection.port,
          state,
          exists: deps.selection.exists,
        });

  /** 種別の実装が登録したメンバー（`register` の `members`）。`validate` があるかを知る。 */
  const members = new Map<string, readonly string[]>();
  const fallbackRegistrations = new Registrations();
  const registrations = () => deps.registrations?.() ?? fallbackRegistrations;
  const typeChecks = createTypeChecks({
    manifests: deps.manifests,
    background: async (extId) => deps.background?.(extId),
    members: (extId, localId) => members.get(`${extId}\u0000${localId}`) ?? [],
    asset: (assetId) => deps.ipc.internalAsset(assetId),
    locale: deps.locale,
  });

  // 枠ごとの購読の解除。同じ枠から 2 度は結ばない。
  const detaches = new Map<Frame, () => void>();

  /** 拡張機能の枠すべてへ、今の写しの全体を送り直す。 */
  async function resyncMirror(extId: string): Promise<void> {
    const all = await feed.snapshot(extId);
    for (const frame of detaches.keys()) {
      if (frame.extensionId !== extId) continue;
      for (const key of MIRROR_KEYS) frame.channel.emit(key, all[key]);
    }
  }

  const app: HostApp = {
    state,
    changes,
    pythonProgress,
    gate,
    suggestions,
    selection,
    deps,
    // 下で作る。
    api: undefined as unknown as HostApi,
    handle: (request) => app.api.handle(request),
    mirrorInit: (extId) => feed.snapshot(extId),
    onFrameCreate(frame) {
      if (detaches.has(frame)) return;
      const emit = (key: string, value: unknown) =>
        frame.channel.emit(key, value);
      const offMirror = feed.attach(frame.extensionId, emit);
      const offChanges = changes.attach(frame.extensionId, emit);
      const offPython = pythonProgress.attach(frame.extensionId, emit);
      detaches.set(frame, () => {
        offMirror();
        offChanges();
        offPython();
      });
      // `init` に入れた値との行き違い（作る前の変化）を補う。
      void feed.snapshot(frame.extensionId).then((all) => {
        if (!detaches.has(frame)) return;
        for (const key of MIRROR_KEYS) emit(key, all[key]);
      });
    },
    onFrameRemove(frame) {
      detaches.get(frame)?.();
      detaches.delete(frame);
      // 裏の枠が無くなる（拡張機能が止まる）とき、開きっぱなしの transaction を捨てる。
      if (frame.role === "background")
        app.api.closeExtension(frame.extensionId);
    },
    onLog(extId, value) {
      const record =
        typeof value === "object" && value !== null
          ? (value as { level?: unknown; args?: unknown })
          : {};
      const level =
        typeof record.level === "string" && LOG_LEVELS.has(record.level)
          ? record.level
          : "info";
      const args = Array.isArray(record.args) ? record.args : [];
      const text = args
        .map((a) => String(a))
        .join(" ")
        .slice(0, MAX_LOG_CHARS);
      // ログの失敗は、拡張機能にも本体にも影響させない。
      void deps.ipc.log(extId, level, text).catch(() => {});
    },
    async refreshSettings() {
      const keys = new Set(deps.manifests.all().flatMap((m) => m.settingKeys));
      const values: Record<string, unknown> = {};
      await Promise.all(
        [...keys].map(async (key) => {
          try {
            const value = await deps.readSetting(key);
            if (value !== undefined) values[key] = value;
          } catch {
            // 読めない設定は、値なしとして扱う。
          }
        }),
      );
      state.set("settings", values);
    },
  };
  const apiBroker = createApiBroker({
    manifests: deps.manifests,
    background: async (extId) => deps.background?.(extId),
  });
  const hostApi = createHostApi(
    {
      ipc: deps.ipc,
      gate,
      state,
      locale: deps.locale,
      manifests: deps.manifests,
      registrations,
      members,
      shell: deps.shell ?? IDLE_SHELL,
      callFrame: async (extId, m, a) => {
        const frame = await deps.background?.(extId);
        if (frame === undefined)
          throw new Error(`extension is not running: ${extId}`);
        return frame.call(m, a);
      },
      typeChecks,
      suggestions,
      ...(selection === undefined ? {} : { selection }),
      onApplied: (set, name) => changes.noteLabel(set.seq, name),
    },
    [apiBroker.handlers, ...(deps.handlers?.(app) ?? [])],
  );
  (app as { api: HostApi }).api = {
    importStaging: hostApi.importStaging,
    handle: (request) => hostApi.handle(request),
    closeExtension: (extId) => {
      hostApi.closeExtension(extId);
      apiBroker.forget(extId);
    },
  };
  return app;
}

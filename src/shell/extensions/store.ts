// 拡張機能の一覧のストア（011。data-model.md の 3.3・4）。
// port の `list` の 1 回の結果から行（`ExtensionRow`）を作り、変更の通知で読み直す。
// 拡張機能が提供する文字列は、`sanitizeText` を通した値だけを行に持つ（research.md R13）。

import { type Accessor, createSignal } from "solid-js";
import type { ExtensionEntryDto, ProblemDto } from "../../ipc";
import { sanitizeText } from "../sanitize-text";
import { safeIconPath } from "./icon-url";
import type { ExtensionsPort, PermissionRisk } from "./port";

const NAME_MAX = 64;
const PUBLISHER_MAX = 64;
const DESCRIPTION_MAX = 400;
const PROBLEM_MAX = 400;
/** 連続した通知を 1 回の読み直しにまとめる待ち時間（ミリ秒）。 */
export const COALESCE_MS = 50;

/** 一覧の行の状態の印。 */
export type ExtensionStatus =
  | "enabled"
  | "disabled"
  | "problem"
  | "missingDependency"
  | "versionMismatch";

export type RowProblem = { kind: string; message: string };

export type RowPermission = { permission: string; risk: PermissionRisk };

export type ExtensionRow = {
  id: string;
  /** 名前（無ければ ID）。`sanitizeText` 済み。 */
  name: string;
  version: string;
  /** 発行元。`sanitizeText` 済み。無ければ null。 */
  publisher: string | null;
  description: string | null;
  /** アイコンの相対パス（拡張機能のフォルダの中。安全な形だけ。無ければ null）。 */
  icon: string | null;
  /** 詳細の説明（Markdown）。画面が `markdown.tsx` で安全な形に描く。無ければ null。 */
  readme: string | null;
  /** 更新履歴（Markdown）。無ければ null。 */
  changelog: string | null;
  status: ExtensionStatus;
  /** `user_disabled` / `dependency_disabled`（無効のとき）。 */
  disabledReason: string | null;
  origin: string;
  problems: RowProblem[];
  permissions: RowPermission[];
};

/** 状態に影響しない問題（警告）。 */
const WARNING_KINDS = new Set(["locale"]);
const MISSING_KINDS = new Set([
  "missingdependency",
  "dependencydisabled",
  "dependencyinvalid",
]);
const VERSION_KINDS = new Set([
  "dependencyversion",
  "engine",
  "pinnedversionmissing",
]);

function kindOf(problem: ProblemDto): string {
  return problem.kind.toLowerCase();
}

/** 状態の印。`problems.kind`（`ProblemKind` の serde 名）と `status` から決める。 */
export function statusOf(entry: ExtensionEntryDto): ExtensionStatus {
  const kinds = entry.problems.map(kindOf).filter((k) => !WARNING_KINDS.has(k));
  if (kinds.some((k) => MISSING_KINDS.has(k))) return "missingDependency";
  if (kinds.some((k) => VERSION_KINDS.has(k))) return "versionMismatch";
  if (entry.status === "invalid" || kinds.length > 0) return "problem";
  if (entry.status === "disabled") return "disabled";
  return "enabled";
}

/** 知らない強さは、安全側（強い権限）に倒す。 */
export function riskOf(value: string): PermissionRisk {
  return value === "normal" || value === "network" ? value : "code";
}

function orNull(value: string | null | undefined, max: number) {
  if (value === null || value === undefined) return null;
  const text = sanitizeText(value, max);
  return text === "" ? null : text;
}

export function toRow(entry: ExtensionEntryDto): ExtensionRow {
  return {
    id: entry.id,
    name: orNull(entry.display_name, NAME_MAX) ?? entry.id,
    version: entry.version,
    publisher: orNull(entry.publisher, PUBLISHER_MAX),
    description: orNull(entry.description, DESCRIPTION_MAX),
    icon: safeIconPath(entry.icon),
    readme: entry.readme ?? null,
    changelog: entry.changelog ?? null,
    status: statusOf(entry),
    disabledReason: entry.disabled_reason ?? null,
    origin: entry.origin,
    problems: entry.problems
      .filter((p) => !WARNING_KINDS.has(kindOf(p)))
      .map((p) => ({
        kind: p.kind,
        message: sanitizeText(p.message, PROBLEM_MAX),
      })),
    permissions: entry.declared_permissions.map((p) => ({
      permission: p.permission,
      risk: riskOf(p.risk),
    })),
  };
}

export type ExtensionStore = {
  rows: Accessor<ExtensionRow[]>;
  /** 読み込みの失敗（無ければ null）。失敗しても行は前のまま。 */
  error: Accessor<string | null>;
  /** 一度でも読み込めたか。 */
  loaded: Accessor<boolean>;
  /** すぐに読み直す。進行中なら、その終了後に 1 回だけ読み直す。 */
  refresh(): Promise<void>;
  dispose(): void;
};

export type ExtensionStoreOptions = {
  port: ExtensionsPort;
  /** `extension_list` に渡す言語（既定は null）。 */
  language?: () => string | null;
  coalesceMs?: number;
};

export function createExtensionStore(
  options: ExtensionStoreOptions,
): ExtensionStore {
  const { port } = options;
  const wait = options.coalesceMs ?? COALESCE_MS;
  const [rows, setRows] = createSignal<ExtensionRow[]>([]);
  const [error, setError] = createSignal<string | null>(null);
  const [loaded, setLoaded] = createSignal(false);

  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let dirty = false;

  async function load(): Promise<void> {
    try {
      const entries = await port.list(options.language?.() ?? null);
      if (disposed) return;
      setRows(entries.map(toRow));
      setError(null);
      setLoaded(true);
    } catch (e) {
      if (disposed) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function refresh(): Promise<void> {
    if (running) {
      dirty = true;
      return running;
    }
    const run = (async () => {
      do {
        dirty = false;
        await load();
      } while (dirty && !disposed);
    })();
    running = run.finally(() => {
      running = undefined;
    });
    return running;
  }

  function schedule(): void {
    if (disposed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, wait);
  }

  const offs = [
    port.onExtensionsChanged(schedule),
    port.onPermissionsChanged(schedule),
  ];

  return {
    rows,
    error,
    loaded,
    refresh,
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      for (const off of offs) off();
    },
  };
}

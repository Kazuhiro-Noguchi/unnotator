// 問題ビューの中身（拡張機能ごとにまとめた Python の問題。011 の data-model.md の `ProblemGroup`）。
// 登録簿・シェルの出どころは `problems-merge.ts`。
import { type Accessor, createSignal } from "solid-js";
import type { ProblemDto } from "../../ipc";
import type { ExtensionsPort } from "../extensions/port";
import { sanitizeText } from "../sanitize-text";
import { describePythonProblem, type ProblemText } from "./problem-text";

/** 詳細の長さの上限（コードポイント）。 */
const DETAIL_MAX = 2000;
const STRING_MAX = 400;
/** 連続した通知を 1 回の読み直しにまとめる待ち時間（ミリ秒）。 */
export const COALESCE_MS = 50;

export type ProblemItem = ProblemText & {
  source: "python" | "registry" | "shell";
  extId: string;
  /** 詳細（浄化済みの JSON か、読めなかったときの元の文）。無ければ null。 */
  detail: string | null;
};

export type ProblemGroup = {
  extId: string;
  items: ProblemItem[];
};

function sanitizeDeep(value: unknown): unknown {
  if (typeof value === "string") return sanitizeText(value, STRING_MAX);
  if (Array.isArray(value)) return value.map(sanitizeDeep);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        sanitizeText(k, STRING_MAX),
        sanitizeDeep(v),
      ]),
    );
  }
  return value;
}

/** `detail`（JSON の文字列）を、浄化した読みやすい文字列にする。空なら null。 */
export function formatDetail(detail: string | null | undefined): string | null {
  if (detail === null || detail === undefined || detail.trim() === "") {
    return null;
  }
  let text: string;
  try {
    const value: unknown = JSON.parse(detail);
    if (
      value === null ||
      (typeof value === "object" && Object.keys(value).length === 0)
    ) {
      return null;
    }
    text = JSON.stringify(sanitizeDeep(value), null, 2);
  } catch {
    text = sanitizeText(detail, DETAIL_MAX);
  }
  return Array.from(text).slice(0, DETAIL_MAX).join("");
}

/** `extension_problems` から `kind: "pythonWorker"` だけを取り出し、拡張機能ごとにまとめる。 */
export function groupPythonProblems(
  problems: readonly ProblemDto[],
): ProblemGroup[] {
  const groups = new Map<string, ProblemItem[]>();
  for (const problem of problems) {
    if (problem.kind !== "pythonWorker") continue;
    const item: ProblemItem = {
      source: "python",
      extId: problem.extension_id,
      ...describePythonProblem(problem.message),
      detail: formatDetail(problem.detail),
    };
    const items = groups.get(problem.extension_id) ?? [];
    items.push(item);
    groups.set(problem.extension_id, items);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([extId, items]) => ({ extId, items }));
}

export type ProblemStore = {
  groups: Accessor<ProblemGroup[]>;
  /** 読み込みの失敗（無ければ null）。 */
  error: Accessor<string | null>;
  refresh(): Promise<void>;
  dispose(): void;
};

/** 同じ拡張機能のグループをまとめ、ID の順に並べる。 */
export function mergeGroups(
  ...lists: readonly (readonly ProblemGroup[])[]
): ProblemGroup[] {
  const merged = new Map<string, ProblemItem[]>();
  for (const list of lists) {
    for (const group of list) {
      const items = merged.get(group.extId) ?? [];
      for (const item of group.items) {
        if (
          !items.some((i) => i.code === item.code && i.detail === item.detail)
        ) {
          items.push(item);
        }
      }
      merged.set(group.extId, items);
    }
  }
  return [...merged.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([extId, items]) => ({ extId, items }));
}

export function createProblemStore(options: {
  port: ExtensionsPort;
  coalesceMs?: number;
  /** ほかの出どころ（起動の遮断など）。`groups` に合わせて出す。 */
  extraGroups?: Accessor<ProblemGroup[]>;
}): ProblemStore {
  const { port } = options;
  const wait = options.coalesceMs ?? COALESCE_MS;
  const [pythonGroups, setGroups] = createSignal<ProblemGroup[]>([]);
  const groups = () =>
    options.extraGroups
      ? mergeGroups(pythonGroups(), options.extraGroups())
      : pythonGroups();
  const [error, setError] = createSignal<string | null>(null);
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function refresh(): Promise<void> {
    try {
      const problems = await port.problems();
      if (disposed) return;
      setGroups(groupPythonProblems(problems));
      setError(null);
    } catch (e) {
      if (disposed) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  function schedule(): void {
    if (disposed || timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      void refresh();
    }, wait);
  }

  const offs = [
    port.onPythonState(schedule),
    port.onExtensionsChanged(schedule),
  ];

  return {
    groups,
    error,
    refresh,
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      for (const off of offs) off();
    },
  };
}

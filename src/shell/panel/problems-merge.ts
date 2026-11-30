// 問題の出どころの統合（contracts/ui-behavior.md の 5）。登録簿・シェルの問題を、拡張機能ごとのグループにする。
// Python の問題は `problems.ts`、起動の遮断は `blocked-problems.ts`。重ねるのは `mergeGroups`。
// 拡張機能が書いた文は、浄化してから詳細に入れる（要素にしない）。
import { type Accessor, createSignal } from "solid-js";
import type { MessageKey } from "../../i18n";
import type { ExtensionRow } from "../extensions/store";
import { sanitizeText } from "../sanitize-text";
import type { ProblemCode, ShellProblem } from "../types";
import type { ProblemText } from "./problem-text";
import type { ProblemGroup, ProblemItem } from "./problems";

const DETAIL_MAX = 2000;

type Entry = {
  titleKey: MessageKey;
  bodyKey: MessageKey;
  actions: ProblemText["actions"];
};

const MISSING = new Set([
  "missingdependency",
  "dependencydisabled",
  "dependencyinvalid",
]);
const VERSION = new Set([
  "dependencyversion",
  "engine",
  "pinnedversionmissing",
]);

const REGISTRY_MISSING: Entry = {
  titleKey: "problems.registry.missingDependency.title",
  bodyKey: "problems.registry.missingDependency.body",
  actions: ["openExtension"],
};
const REGISTRY_VERSION: Entry = {
  titleKey: "problems.registry.versionMismatch.title",
  bodyKey: "problems.registry.versionMismatch.body",
  actions: ["openExtension"],
};
const REGISTRY_MANIFEST: Entry = {
  titleKey: "problems.registry.manifestInvalid.title",
  bodyKey: "problems.registry.manifestInvalid.body",
  actions: ["openExtension"],
};

function sortGroups(groups: Map<string, ProblemItem[]>): ProblemGroup[] {
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([extId, items]) => ({ extId, items }));
}

/** 登録簿の問題（`ExtensionStore` の行の `problems`。浄化済み）を、拡張機能ごとにまとめる。 */
export function groupRegistryProblems(
  rows: readonly ExtensionRow[],
): ProblemGroup[] {
  const groups = new Map<string, ProblemItem[]>();
  for (const row of rows) {
    for (const problem of row.problems) {
      const kind = problem.kind.toLowerCase();
      // Python の問題は `problems.ts` が別に出す（二重にしない）。
      if (kind === "pythonworker") continue;
      const entry = MISSING.has(kind)
        ? REGISTRY_MISSING
        : VERSION.has(kind)
          ? REGISTRY_VERSION
          : REGISTRY_MANIFEST;
      const items = groups.get(row.id) ?? [];
      items.push({
        source: "registry",
        extId: row.id,
        code: problem.kind,
        known: true,
        ...entry,
        actions: [...entry.actions],
        detail: problem.message === "" ? null : problem.message,
      });
      groups.set(row.id, items);
    }
  }
  return sortGroups(groups);
}

const SHELL_ENTRIES: Partial<Record<ProblemCode, Entry>> = {
  "extension.failure": {
    titleKey: "problems.shell.failure.title",
    bodyKey: "problems.shell.failure.body",
    actions: ["openExtension", "openOutput"],
  },
  "extension.rejected": {
    titleKey: "problems.shell.rejected.title",
    bodyKey: "problems.shell.rejected.body",
    actions: ["openExtension", "openOutput"],
  },
  "extension.disabled": {
    titleKey: "problems.shell.disabled.title",
    bodyKey: "problems.shell.disabled.body",
    actions: ["openExtension", "openOutput"],
  },
  "extension.unresponsive": {
    titleKey: "problems.shell.unresponsive.title",
    bodyKey: "problems.shell.unresponsive.body",
    actions: ["openExtension", "openOutput"],
  },
};

/** シェルの問題（`source` は拡張機能 ID）のうち、有効化の失敗・拒否・無効化・無応答を、拡張機能ごとにまとめる。 */
export function groupShellProblems(
  problems: readonly ShellProblem[],
): ProblemGroup[] {
  const groups = new Map<string, ProblemItem[]>();
  for (const problem of problems) {
    const entry = SHELL_ENTRIES[problem.code];
    if (!entry) continue;
    const message = sanitizeText(problem.message, DETAIL_MAX);
    const items = groups.get(problem.source) ?? [];
    items.push({
      source: "shell",
      extId: problem.source,
      code: problem.code,
      known: true,
      ...entry,
      actions: [...entry.actions],
      detail: message === "" ? null : message,
    });
    groups.set(problem.source, items);
  }
  return sortGroups(groups);
}

/** `problemStore` の変化に追従するグループ。 */
export function createShellProblemGroups(source: {
  list(): ShellProblem[];
  subscribe(listener: () => void): () => void;
}): { groups: Accessor<ProblemGroup[]>; dispose(): void } {
  const [groups, setGroups] = createSignal(groupShellProblems(source.list()));
  const off = source.subscribe(() =>
    setGroups(groupShellProblems(source.list())),
  );
  return { groups, dispose: off };
}

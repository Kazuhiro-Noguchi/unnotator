// 起動の遮断の問題（research.md R7）。制限モード中に Python を起動できない拡張機能を、「問題」に出す。
// 元は 2 つ: (1) 制限中 × `python.spawn` を宣言している有効な拡張機能（導出）、
// (2) Python 要求の失敗応答の `data.reason == "start_blocked"`（`reportFailure`）。同じ拡張機能は 1 件にまとめる。
// 信頼して制限が解けると、どちらも消える。
import { type Accessor, createSignal } from "solid-js";
import type { ExtensionStore } from "../extensions/store";
import { isRestricted, type TrustStore } from "../trust/store";
import { describePythonProblem } from "./problem-text";
import type { ProblemGroup } from "./problems";

const SPAWN_PERMISSION = "python.spawn";
export const START_BLOCKED = "start_blocked";

export type BlockedProblems = {
  groups: Accessor<ProblemGroup[]>;
  /** Python 要求の失敗（`HostApiError.details.data` など）を渡す。`start_blocked` のときだけ記録する。 */
  reportFailure(extId: string, data: unknown): void;
  dispose(): void;
};

/** 失敗応答の `data.reason` が `start_blocked` か（文字列、または `{ code }`）。 */
function isStartBlocked(data: unknown): boolean {
  if (typeof data !== "object" || data === null) return false;
  const reason = (data as { reason?: unknown }).reason;
  if (reason === START_BLOCKED) return true;
  return (
    typeof reason === "object" &&
    reason !== null &&
    (reason as { code?: unknown }).code === START_BLOCKED
  );
}

export function createBlockedProblems(options: {
  trust: Pick<TrustStore, "state" | "subscribe">;
  extensions: Pick<ExtensionStore, "rows">;
}): BlockedProblems {
  const { trust, extensions } = options;
  const [restricted, setRestricted] = createSignal(isRestricted(trust.state()));
  const [reported, setReported] = createSignal<ReadonlySet<string>>(
    new Set<string>(),
  );

  const off = trust.subscribe(() => {
    const now = isRestricted(trust.state());
    setRestricted(now);
    if (!now) setReported(new Set<string>());
  });

  const groups = (): ProblemGroup[] => {
    if (!restricted()) return [];
    const blocked = new Set(reported());
    for (const row of extensions.rows()) {
      if (
        row.status === "enabled" &&
        row.permissions.some((p) => p.permission === SPAWN_PERMISSION)
      ) {
        blocked.add(row.id);
      }
    }
    return [...blocked]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((extId) => ({
        extId,
        items: [
          {
            source: "python" as const,
            extId,
            ...describePythonProblem(START_BLOCKED),
            detail: null,
          },
        ],
      }));
  };

  return {
    groups,
    reportFailure(extId, data) {
      if (!isRestricted(trust.state()) || !isStartBlocked(data)) return;
      if (reported().has(extId)) return;
      setReported(new Set([...reported(), extId]));
    },
    dispose: off,
  };
}

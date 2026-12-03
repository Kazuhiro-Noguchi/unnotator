// 推奨の拡張機能のストア（011 T045。data-model.md の `RecommendationItem`・R11）。
// `extensions_check`（`.unnotator/extensions.json` を読む）の結果と、導入済みで無効のものを突き合わせて、案内の行にする。
// 読み取りだけを行う。導入・有効化・権限の付与は、利用者が行の [導入…]・[有効にする] を押したときだけ、画面が呼ぶ（SC-004）。
// ID・範囲は、プロジェクトのファイル由来（信頼しない）なので、`sanitizeText` を通す。

import { type Accessor, createSignal } from "solid-js";
import { sanitizeText } from "../sanitize-text";
import type { ExtensionsPort } from "./port";
import type { ExtensionRow } from "./store";

const ID_MAX = 128;
const RANGE_MAX = 64;

export type RecommendationKind = "missing" | "disabled" | "version_mismatch";

export type RecommendationItem = {
  id: string;
  /** 必要な版の範囲（`1.2.3`・`^1.2.3`・`*` など）。 */
  range: string;
  kind: RecommendationKind;
  /** 利用者が案内を閉じたか。 */
  dismissed: boolean;
};

/** `idle`: プロジェクトを開いていない。`unreadable`: 推奨の一覧を読めなかった。 */
export type RecommendationPhase = "idle" | "loading" | "ready" | "unreadable";

export type RecommendationStore = {
  phase: Accessor<RecommendationPhase>;
  /** 案内に出す行（閉じたものを除く）。 */
  items: Accessor<RecommendationItem[]>;
  /** 閉じた行の数（「推奨を表示」で戻せる）。 */
  dismissedCount: Accessor<number>;
  /** 読み直す。後から呼んだ読み込みが優先される。 */
  refresh(): Promise<void>;
  /** 案内の行を閉じる（記録する）。推奨そのものは消えない。失敗したら行は残る。 */
  dismiss(id: string): Promise<void>;
  /** 閉じたものを、すべて戻す（「推奨を表示」）。 */
  restoreDismissed(): Promise<void>;
  dispose(): void;
};

export type RecommendationStoreOptions = {
  port: ExtensionsPort;
  /** 開いているプロジェクトのフォルダ（開いていなければ null）。 */
  folder: () => string | null;
  /** 導入済みの拡張機能（一覧の行）。 */
  installed: () => readonly Pick<
    ExtensionRow,
    "id" | "version" | "status" | "disabledReason"
  >[];
};

export function createRecommendationStore(
  options: RecommendationStoreOptions,
): RecommendationStore {
  const { port } = options;
  const [phase, setPhase] = createSignal<RecommendationPhase>("idle");
  const [all, setAll] = createSignal<RecommendationItem[]>([]);
  let generation = 0;
  let disposed = false;

  const items = () => all().filter((item) => !item.dismissed);
  const dismissedCount = () => all().filter((item) => item.dismissed).length;

  async function refresh(): Promise<void> {
    const mine = ++generation;
    const folder = options.folder();
    if (folder === null) {
      setAll([]);
      setPhase("idle");
      return;
    }
    setPhase("loading");
    const rows = options.installed();
    // 無効なものは「導入済み」として渡さない。そうすると missing として返るので、無効の案内（disabled）に振り分けられる。
    const disabled = new Set(
      rows.filter((row) => row.status === "disabled").map((row) => row.id),
    );
    const installed = rows
      .filter((row) => row.status !== "disabled")
      .map((row) => ({ id: row.id, version: row.version }));
    let dismissed: string[] = [];
    try {
      const [check, closed] = await Promise.all([
        port.checkRecommended(installed),
        port.recommendationsDismissed(folder).catch(() => [] as string[]),
      ]);
      dismissed = closed;
      if (mine !== generation || disposed) return;
      if (check.warnings.length > 0) {
        setAll([]);
        setPhase("unreadable");
        return;
      }
      const closedIds = new Set(
        dismissed.map((id) => sanitizeText(id, ID_MAX)),
      );
      const make = (
        id: string,
        range: string,
        kind: RecommendationKind,
      ): RecommendationItem => {
        const clean = sanitizeText(id, ID_MAX);
        return {
          id: clean,
          range: sanitizeText(range, RANGE_MAX),
          kind,
          dismissed: closedIds.has(clean),
        };
      };
      setAll([
        ...check.missing.map((r) =>
          make(r.id, r.version, disabled.has(r.id) ? "disabled" : "missing"),
        ),
        ...check.version_mismatch.map((m) =>
          make(m.id, m.required, "version_mismatch"),
        ),
      ]);
      setPhase("ready");
    } catch {
      if (mine !== generation || disposed) return;
      setAll([]);
      setPhase("unreadable");
    }
  }

  async function setDismissed(id: string, on: boolean): Promise<boolean> {
    const folder = options.folder();
    if (folder === null) return false;
    try {
      await port.recommendationsDismiss(folder, id, on);
    } catch {
      return false;
    }
    if (disposed) return false;
    setAll((current) =>
      current.map((item) =>
        item.id === id ? { ...item, dismissed: on } : item,
      ),
    );
    return true;
  }

  return {
    phase,
    items,
    dismissedCount,
    refresh,
    dismiss: async (id) => {
      await setDismissed(id, true);
    },
    restoreDismissed: async () => {
      for (const item of all().filter((i) => i.dismissed)) {
        await setDismissed(item.id, false);
      }
    },
    dispose() {
      disposed = true;
      generation++;
    },
  };
}

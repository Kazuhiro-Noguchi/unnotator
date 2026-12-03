// 書き出し前の警告の計算（T066。FR-035〜FR-037）。
// `transfer_type_counts`（対象の範囲の種別ごとの件数）と、porter が宣言した `annotationTypes` を突き合わせる。
// 宣言に無い種別（拡張機能が外れて実装が無い「未対応」の種別を含む）は、書き出されないものとして数える。
// 宣言の省略は、すべての種別に対応（FR-037）。コアは、種別の中身を知らない（ID の文字列として扱う）。

import type { TransferPort, TransferScope, TypeCount } from "./port";

/** 書き出されない種別と、その件数。 */
export interface TypeWarning {
  type: string;
  count: number;
}

/** 警告の計算の状態。 */
export type PreflightState =
  | { status: "idle" }
  | { status: "counting" }
  | { status: "ready"; warnings: TypeWarning[] }
  | { status: "error"; message: string };

/** 数えるのを待つ時間（対象・ラベルの変更を、まとめて 1 回にする）。 */
export const PREFLIGHT_DEBOUNCE_MS = 200;

/** 種別ごとの件数と宣言の突き合わせ。`supported` が `undefined` なら、警告は無い。 */
export function computeWarnings(
  counts: readonly TypeCount[],
  supported: readonly string[] | undefined,
): TypeWarning[] {
  if (supported === undefined) return [];
  const known = new Set(supported);
  const warnings: TypeWarning[] = [];
  for (const { type, count } of counts) {
    if (known.has(type) || count === null || count <= 0) continue;
    warnings.push({ type, count });
  }
  return warnings;
}

export interface PreflightDeps {
  port: Pick<TransferPort, "typeCounts">;
  /** 既定は 200 ms。 */
  delayMs?: number;
}

export interface Preflight {
  state(): PreflightState;
  /**
   * 対象か porter が変わったときに呼ぶ。デバウンスしてから数える。数えている間は `counting`。
   * `annotationTypes` が `undefined`（宣言の省略）なら、数えずに、警告なしの `ready` にする。
   */
  update(
    scope: TransferScope,
    annotationTypes: readonly string[] | undefined,
  ): void;
  /** 待っている数え直しを捨て、`idle` に戻す（形式を選んでいないとき）。 */
  clear(): void;
  /** 待たずに、いま数える（実行前の確認用）。失敗は投げる。状態は変えない。 */
  check(
    scope: TransferScope,
    annotationTypes: readonly string[] | undefined,
  ): Promise<TypeWarning[]>;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

export function createPreflight(deps: PreflightDeps): Preflight {
  const delay = deps.delayMs ?? PREFLIGHT_DEBOUNCE_MS;
  let current: PreflightState = { status: "idle" };
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  const set = (next: PreflightState) => {
    current = next;
    for (const listener of [...listeners]) listener();
  };
  const cancelTimer = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };

  async function count(
    scope: TransferScope,
    types: readonly string[] | undefined,
  ): Promise<TypeWarning[]> {
    if (types === undefined) return [];
    return computeWarnings(await deps.port.typeCounts(scope), types);
  }

  return {
    state: () => current,
    update(scope, types) {
      cancelTimer();
      const mine = ++generation;
      if (types === undefined) {
        set({ status: "ready", warnings: [] });
        return;
      }
      set({ status: "counting" });
      timer = setTimeout(() => {
        timer = undefined;
        count(scope, types).then(
          (warnings) => {
            if (mine === generation) set({ status: "ready", warnings });
          },
          (error: unknown) => {
            if (mine === generation) {
              set({
                status: "error",
                message: error instanceof Error ? error.message : String(error),
              });
            }
          },
        );
      }, delay);
    },
    clear() {
      cancelTimer();
      generation += 1;
      if (current.status !== "idle") set({ status: "idle" });
    },
    check: (scope, types) => count(scope, types),
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    dispose() {
      cancelTimer();
      generation += 1;
      listeners.clear();
    },
  };
}

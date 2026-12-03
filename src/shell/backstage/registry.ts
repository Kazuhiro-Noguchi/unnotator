// Backstage（ファイルタブ）のタブの差し込み口（specs/012-import-export/research.md R7）。
// 足せるのはシェルの TS コードだけ。拡張機能（マニフェスト）からは足せない。
import type { JSX } from "solid-js";
import type { Context, Disposable, ProblemSink, Title } from "../types";
import { createWhen } from "../when/parse";

export interface BackstagePage {
  /** 一意。コアは `home`・`import`・`export`。 */
  id: string;
  title: Title;
  /** `$(name)` またはアイコンの相対パス。 */
  icon: string;
  /** 小さいものが先。同じ値は登録順。 */
  order: number;
  /** 偽のあいだは、押せない状態で出す（省略 = いつでも）。 */
  when?: string;
  /** `when` が偽のときに、タブの近くへ出す理由。 */
  reason?: Title;
  page: () => JSX.Element;
  /** 登録した機能の名前（`unregister` で、まとめて解除する）。 */
  source: string;
}

export interface BackstageEntry {
  page: BackstagePage;
  enabled: boolean;
}

export function createBackstageRegistry(ctx: Context, report: ProblemSink) {
  const pages = new Map<string, BackstagePage>();
  const conditions = new Map<string, () => boolean>();
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };

  return {
    /** 同じ `id` は拒否する（先に登録したものを壊さない）。 */
    register(page: BackstagePage): Disposable {
      if (pages.has(page.id)) {
        throw new Error(`backstage page "${page.id}" is already registered`);
      }
      pages.set(page.id, page);
      conditions.set(page.id, createWhen(page.when, ctx, report, page.source));
      emit();
      return {
        dispose() {
          if (pages.get(page.id) !== page) return;
          pages.delete(page.id);
          conditions.delete(page.id);
          emit();
        },
      };
    },
    unregister(source: string): void {
      for (const [id, page] of pages) {
        if (page.source === source) {
          pages.delete(id);
          conditions.delete(id);
        }
      }
      emit();
    },
    get: (id: string): BackstagePage | undefined => pages.get(id),
    /** `order` の順（同じ値は登録順）。`when` が偽のものは `enabled = false`。 */
    list(): BackstageEntry[] {
      return [...pages.values()]
        .map((page, index) => ({ page, index }))
        .sort((a, b) => a.page.order - b.page.order || a.index - b.index)
        .map(({ page }) => ({
          page,
          enabled: conditions.get(page.id)?.() !== false,
        }));
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export type BackstageRegistry = ReturnType<typeof createBackstageRegistry>;

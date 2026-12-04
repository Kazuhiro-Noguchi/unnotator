// Backstage（ファイルタブ）のタブの差し込み口（specs/012-import-export/research.md R7）。
//
// 【使い方（014 のテーマの一覧など、あとから別の機能がタブを足すとき）】
// シェルの TS コードから、`services.ts` の `backstage`（この登録簿の実体）に `register` を呼ぶ。コアの変更は要らない。
//
//   const handle = backstage.register({
//     id: "themes",                          // 一意。コアの `new`・`open`・`save`・`saveAs`・`import`・`export` と重ねない（重なると例外）
//     title: { key: "themes.title" },        // `Title`: 辞書のキー、または { ja, en }
//     icon: "$(paintcan)",                   // `$(name)` またはアイコンの相対パス
//     order: 30,                             // 小さいものが先。コアは new=0・open=1・save=2・saveAs=3・import=10・export=20。同じ値は登録順
//     when: "projectOpen",                   // 省略 = いつでも。偽のあいだは、押せない状態で出す（FR-004）
//     reason: { key: "backstage.needsProject" }, // `when` が偽のときに、タブの近くへ出す理由（省略 = 「今は使えません。」）
//     page: () => <ThemesPage />,            // 選ばれたときに描く。実行ごとに作り直される
//     source: "014-theme",                   // 登録した機能の名前。`unregister(source)` でまとめて外せる
//   });
//   handle.dispose();                        // 1 つだけ外す（登録した本人のものだけ）
//
// - `when` はコンテキストの式（`createWhen`）。式の変化に、タブの有効・無効が追従する。
// - 一覧の変化は `subscribe` で受ける。`Backstage` が追従するので、呼び出し側は何もしない。
// - 文言は日英の辞書か `{ ja, en }`。色はテーマの変数だけを使う（`check-theme`）。
//
// 【マニフェストからは足せない】
// この登録簿に足せるのは、シェルの TS コードだけ。拡張機能（`manifest.json` の `contributes`）からは、
// Backstage のタブを足せない。足せるようにするには、マニフェストの契約（スキーマ。契約のファイル）の変更が要る
// （契約の変更は、人の判断）。012 では契約を変えないので、拡張機能向けの口は無い。
// 拡張機能が Backstage に関われるのは、マニフェストの `exporters` / `importers` で宣言した形式として、
// 「書き出し」「取り込み」のタブの一覧に並ぶことだけ。
import type { JSX } from "solid-js";
import type { Context, Disposable, ProblemSink, Title } from "../types";
import { createWhen } from "../when/parse";

/** タブ 1 つの宣言。使い方は、ファイルの先頭のコメントを見る。 */
export interface BackstagePage {
  /** 一意。コアは `new`・`open`・`save`・`saveAs`・`import`・`export`。 */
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

/** 一覧の 1 行。`enabled = false` は、`when` が偽（押せない状態で出し、`page.reason` を示す）。 */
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
    /**
     * タブを足す。シェルの TS コード専用（マニフェストからは呼べない）。同じ `id` は例外で拒否する
     * （先に登録したものを壊さない）。戻り値の `dispose` で外す。
     */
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
    /** `source` が同じタブを、まとめて外す。 */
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

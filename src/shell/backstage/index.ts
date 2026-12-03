// Backstage の「書き出し」ページの差し込み（T030）。
// ページの部品は、本体の組み立て（App）が `provideExportPage` で渡した部品（形式の一覧・実行・ダイアログ）を使う。
// 渡される前（試験・開発の素の起動）は、案内だけを出す。
import { createSignal } from "solid-js";
import { createComponent } from "solid-js/web";
import ExportPage, { type ExportPageDeps } from "./pages/ExportPage";
import { GuidePage } from "./pages/GuidePage";
import ImportPage, { type ImportPageDeps } from "./pages/ImportPage";
import type { BackstageRegistry } from "./registry";

export type { ExportPageDeps, ImportPageDeps };

const [exportDeps, setExportDeps] = createSignal<ExportPageDeps | null>(null);

/** 書き出しのタブが使う部品を渡す（起動時に 1 回）。 */
export function provideExportPage(deps: ExportPageDeps | null): void {
  setExportDeps(deps);
}

const [importDeps, setImportDeps] = createSignal<ImportPageDeps | null>(null);

/** 取り込みのタブが使う部品を渡す（起動時に 1 回）。 */
export function provideImportPage(deps: ImportPageDeps | null): void {
  setImportDeps(deps);
}

/** 登録簿へ、`import` のページを足す。 */
export function registerImportPage(
  registry: BackstageRegistry,
  source: string,
): void {
  registry.register({
    id: "import",
    title: { key: "backstage.import" },
    icon: "$(install)",
    order: 10,
    when: "projectOpen",
    reason: { key: "backstage.needsProject" },
    page: () => {
      const deps = importDeps();
      return deps === null
        ? createComponent(GuidePage, { message: "backstage.import.guide" })
        : createComponent(ImportPage, { deps });
    },
    source,
  });
}

/** 登録簿へ、`export` のページを足す。 */
export function registerExportPage(
  registry: BackstageRegistry,
  source: string,
): void {
  registry.register({
    id: "export",
    title: { key: "backstage.export" },
    icon: "$(output)",
    order: 20,
    when: "projectOpen",
    reason: { key: "backstage.needsProject" },
    page: () => {
      const deps = exportDeps();
      return deps === null
        ? createComponent(GuidePage, { message: "backstage.export.guide" })
        : createComponent(ExportPage, { deps });
    },
    source,
  });
}

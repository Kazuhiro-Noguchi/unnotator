// 取り込み・書き出しのページの差し込み（T030。今はリボンから開くダイアログ `TransferDialog` が描く）。
// ページの部品は、本体の組み立て（App）が `provideExportPage` で渡した部品（形式の一覧・実行・ダイアログ）を使う。
// 渡される前（試験・開発の素の起動）は、案内だけを出す。
import { createSignal, type JSX } from "solid-js";
import { createComponent } from "solid-js/web";
import ImportBody from "./ImportBody";
import type { AssetAddDeps } from "./pages/AssetAddPage";
import ExportPage, { type ExportPageDeps } from "./pages/ExportPage";
import { GuidePage } from "./pages/GuidePage";
import ImportPage, { type ImportPageDeps } from "./pages/ImportPage";

export type { AssetAddDeps, ExportPageDeps, ImportPageDeps };

const [exportDeps, setExportDeps] = createSignal<ExportPageDeps | null>(null);

/** 書き出しのダイアログが使う部品を渡す（起動時に 1 回）。 */
export function provideExportPage(deps: ExportPageDeps | null): void {
  setExportDeps(deps);
}

const [importDeps, setImportDeps] = createSignal<ImportPageDeps | null>(null);

/** 取り込みのダイアログが使う部品を渡す（起動時に 1 回）。 */
export function provideImportPage(deps: ImportPageDeps | null): void {
  setImportDeps(deps);
}

const [assetAddDeps, setAssetAddDeps] = createSignal<AssetAddDeps | null>(null);

/** アセットの追加（本体の機能）が使う部品を渡す（起動時に 1 回）。 */
export function provideAssetAddPage(deps: AssetAddDeps | null): void {
  setAssetAddDeps(deps);
}

/** インポートのダイアログの中身（アセットの追加 / アノテーションのインポート）。部品を渡す前は、案内だけ。 */
export function importPageBody(): JSX.Element {
  return createComponent(ImportBody, {
    assetAdd: assetAddDeps(),
    annotations: importDeps(),
  });
}

/** 書き出しのページ（ダイアログが描く）。部品を渡す前は、案内だけ。 */
export function exportPageBody(): JSX.Element {
  const deps = exportDeps();
  return deps === null
    ? createComponent(GuidePage, { message: "backstage.export.guide" })
    : createComponent(ExportPage, { deps });
}

// 重ねて出す部品（パレット・設定・バージョン情報・Backstage・フォルダの入力）の開閉の状態。
import { createSignal } from "solid-js";

export const [paletteOpen, setPaletteOpen] = createSignal(false);
export const [settingsOpen, setSettingsOpen] = createSignal(false);
/** 設定画面で最初に開くページ（`openSettingsPage` が入れ、設定画面が受け取って空に戻す）。 */
export const [settingsPageRequest, setSettingsPageRequest] = createSignal<
  string | null
>(null);

/** 設定画面を、指定のページで開く（開いていれば、そのページへ移る）。 */
export function openSettingsPage(page: string): void {
  setSettingsPageRequest(page);
  setSettingsOpen(true);
}
export const [aboutOpen, setAboutOpen] = createSignal(false);
export const [backstageOpen, setBackstageOpen] = createSignal(false);
/**
 * Backstage で選んでいるタブの `id`（`BackstageRegistry` の `id`）。空 = 未選択
 * （Backstage が、選べる最初のタブを出す。選べるタブが無ければ、空の状態を出す）。
 */
export const [backstagePage, setBackstagePage] = createSignal("");

/** Backstage を開く。`page` を渡すと、そのタブへ移る（省略 = 未選択。選べる最初のタブが出る）。 */
export function openBackstage(page = ""): void {
  setBackstagePage(page);
  setBackstageOpen(true);
}
export const [schemaOpen, setSchemaOpen] = createSignal(false);

export interface FolderRequest {
  title: string;
  resolve: (path: string | null) => void;
}
export const [folderRequest, setFolderRequest] =
  createSignal<FolderRequest | null>(null);

/** 既定の FolderPicker。パスを入力する簡易のダイアログを開いて、結果を待つ。 */
export const dialogFolderPicker = {
  pick(options: { title: string }): Promise<string | null> {
    return new Promise((resolve) => {
      setFolderRequest({
        title: options.title,
        resolve: (path) => {
          setFolderRequest(null);
          resolve(path);
        },
      });
    });
  },
};

/** ウィンドウを閉じるときの、未保存の確認。選ばれるまで待つ。 */
export const [closeRequest, setCloseRequest] = createSignal<{
  /** 採用していない候補の件数（保存されず、閉じると捨てられる）。 */
  suggestions: number;
  resolve: (decision: "save" | "discard" | "cancel") => void;
} | null>(null);

export function askCloseDecision(
  suggestions = 0,
): Promise<"save" | "discard" | "cancel"> {
  return new Promise((resolve) => {
    setCloseRequest({
      suggestions,
      resolve: (decision) => {
        setCloseRequest(null);
        resolve(decision);
      },
    });
  });
}

/** リボンで選んでいるタブ。 */
export const [ribbonSelected, setRibbonSelected] = createSignal("home");

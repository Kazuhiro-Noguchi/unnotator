// 重ねて出す部品（パレット・設定・バージョン情報・Backstage・取り込み／書き出し・フォルダの入力）の開閉の状態。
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

/** 取り込み・書き出しのダイアログ（リボンの「インポート」「エクスポート」から開く）。null = 閉じている。 */
export const [transferDialog, setTransferDialog] = createSignal<
  "import" | "export" | null
>(null);

export function openTransferDialog(kind: "import" | "export"): void {
  setTransferDialog(kind);
}

export function closeTransferDialog(): void {
  setTransferDialog(null);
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

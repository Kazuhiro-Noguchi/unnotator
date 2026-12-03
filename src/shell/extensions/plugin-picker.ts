// 導入する拡張機能のファイル（`.unnoplugin`）を選ぶ入口（`createNativeFolderPicker` と同じ作り）。
// OS 標準のダイアログを開けないとき（ブラウザでの開発など）だけ、簡易のダイアログ（fallback）に切り替える。
import { t } from "../../i18n";
import type { FolderPicker } from "../settings/folder-picker";

export const PLUGIN_EXTENSION = "unnoplugin";

/** `@tauri-apps/plugin-dialog` の `open` のうち、使う部分。 */
export type OpenFileDialog = (options: {
  directory: false;
  multiple: false;
  title: string;
  filters: { name: string; extensions: string[] }[];
}) => Promise<string | null>;

/** `.unnoplugin` を選ぶ。キャンセルは null。 */
export function createPluginPicker(
  openDialog: OpenFileDialog,
  fallback: FolderPicker,
): () => Promise<string | null> {
  const title = () => t("extensions.install.pickTitle");
  return async () => {
    try {
      return await openDialog({
        directory: false,
        multiple: false,
        title: title(),
        filters: [
          {
            name: t("extensions.install.fileFilter"),
            extensions: [PLUGIN_EXTENSION],
          },
        ],
      });
    } catch {
      return fallback.pick({ title: title() });
    }
  };
}

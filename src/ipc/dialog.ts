// OS 標準のダイアログ（tauri-plugin-dialog）。Tauri との通信は、ここだけを通す。
import { open, save } from "@tauri-apps/plugin-dialog";

/** フォルダを 1 つ選ぶ。キャンセルは null。 */
export const openDirectoryDialog = (options: {
  directory: true;
  multiple: false;
  title: string;
  canCreateDirectories: boolean;
}): Promise<string | null> => open(options);

/** 導入する拡張機能（`.unnoplugin`）を 1 つ選ぶ。キャンセルは null。 */
export const openPluginFileDialog = (options: {
  directory: false;
  multiple: false;
  title: string;
  filters: { name: string; extensions: string[] }[];
}): Promise<string | null> => open(options);

/** 保存先のファイルを 1 つ選ぶ（書き出し）。キャンセルは null。 */
export const saveFileDialog = (options: {
  title: string;
  filters: { name: string; extensions: string[] }[];
}): Promise<string | null> => save(options);

/** 取り込むファイルを 1 つ選ぶ。キャンセルは null。 */
export const openFileDialog = (options: {
  directory: false;
  multiple: false;
  title: string;
  filters: { name: string; extensions: string[] }[];
}): Promise<string | null> => open(options);

/** コピーするファイルを複数選ぶ（アセットの追加）。キャンセルは null。 */
export const openFilesDialog = (options: {
  directory: false;
  multiple: true;
  title: string;
}): Promise<string[] | null> => open(options);

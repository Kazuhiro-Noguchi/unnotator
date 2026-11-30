// 開発者モードの節が使うものの型（JSX を含まない。`.tsx` に型の矢印を置くと、文字の直書きの検査が誤検出するため分ける）。
import type { ExtensionsPort } from "../extensions/port";

/**
 * 節が使う port の部分。フォルダの追加・削除は、まだ結ばれていないことがあるので、任意。
 * 無ければ、一覧は読むだけにして、操作は出さない。
 */
export type DevModePort = Pick<ExtensionsPort, "devModeGet" | "devModeSet"> & {
  devModeAddFolder?: ((path: string) => Promise<void>) | undefined;
  devModeRemoveFolder?: ((path: string) => Promise<void>) | undefined;
};

/** 開発用フォルダを選ぶ（キャンセルは null）。 */
export type PickFolder = () => Promise<string | null>;

/** 値を返さない非同期の処理。 */
export type Action = () => Promise<void>;

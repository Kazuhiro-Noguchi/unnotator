// 拡張機能の表示名。サイドバーの行（`ExtensionRow`。浄化済み）の名前を使い、無ければ ID を浄化して使う。

import type { ExtensionRow } from "../extensions/store";
import { sanitizeText } from "../sanitize-text";

const NAME_MAX = 64;

export function extensionName(
  rows: readonly ExtensionRow[],
  extId: string,
): string {
  return (
    rows.find((row) => row.id === extId)?.name ?? sanitizeText(extId, NAME_MAX)
  );
}

/** ボタンの処理の失敗を、行に出す文にする。 */
export function errorText(error: unknown): string {
  return sanitizeText(
    error instanceof Error ? error.message : String(error),
    400,
  );
}

/** 値を返さない非同期の処理（ボタンの操作）。 */
export type AsyncAction = () => Promise<void>;

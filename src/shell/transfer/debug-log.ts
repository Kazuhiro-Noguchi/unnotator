// 書き出し・取り込みの debug ログ（TS 側）。「出力」ビューには足さない（あちらは Rust の tracing の行を映す）。
// 開発時（`import.meta.env.DEV`）だけ `console.debug` に出す薄い関数。試験では差し替えられる。
// 出してよいのは、拡張機能 ID・porter・セッション・件数・バイト数・所要時間・理由コード・段階の名前だけ。
// ファイルの中身・アノテーションのデータ・パス全体は渡さない（値は文字列・数・真偽に限る）。

export type TransferLogValue = string | number | boolean | undefined;
export type TransferLogFields = Readonly<Record<string, TransferLogValue>>;

/** `event`: 何が起きたか（短い英語の識別子）。`fields`: 上の値だけ。 */
export type TransferDebugLog = (
  event: string,
  fields: TransferLogFields,
) => void;

/** 何も出さない（既定の注入先にも使う）。 */
export const noTransferLog: TransferDebugLog = () => {};

/** 開発時だけ `console.debug` へ。製品のビルドでは何もしない。 */
export const consoleTransferLog: TransferDebugLog = (event, fields) => {
  if (!import.meta.env.DEV) return;
  console.debug("[transfer]", event, fields);
};

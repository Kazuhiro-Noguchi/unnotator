// プロジェクトを開く流れ。信頼の判定と制限の準備を、プロジェクトのデータを開く前に済ませる（research.md の R2）。
import type { TrustStore } from "./store";

export async function openWithTrust<T>(options: {
  trust: Pick<TrustStore, "beforeOpen" | "close">;
  folder: string;
  /** プロジェクトのデータを開く呼び出し（`projectOpen`）。 */
  open: () => Promise<T>;
}): Promise<T> {
  await options.trust.beforeOpen(options.folder);
  try {
    return await options.open();
  } catch (error) {
    // 開けなかった: 開いていない状態に戻す（制限も解く）。
    await options.trust.close();
    throw error;
  }
}

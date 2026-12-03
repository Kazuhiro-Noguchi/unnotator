// 編集の抑止の文脈キー `transferRunning`（T043。contracts/ui-behavior.md の 5）。
// 取り込みの作業場を持つあいだ（Rust の `transfer://lock`）と、画面が取り込みを実行しているあいだ、true。
// 書き出しは、プロジェクトを変えないので、編集を止めない（保存と切り替えの確認だけ。`guard.ts`）。
import type { Context } from "../types";
import type { TransferPort } from "./port";
import type { TransferRunner } from "./runner";

/** 編集・保存・切り替えのコマンドが `when` で見る文脈キー。 */
export const TRANSFER_RUNNING = "transferRunning";

/** 解除関数を返す。 */
export function bindTransferLock(deps: {
  ctx: Pick<Context, "set">;
  runner: Pick<TransferRunner, "current" | "isActive" | "subscribe">;
  port: Pick<TransferPort, "onLock">;
  /** 状態が変わったときの通知（ステータスバーの理由など）。 */
  onChange?: (running: boolean) => void;
}): () => void {
  let locked = false;
  let last: boolean | null = null;

  const refresh = () => {
    const importing =
      deps.runner.isActive() && deps.runner.current()?.kind === "import";
    const running = locked || importing;
    if (running === last) return;
    last = running;
    deps.ctx.set(TRANSFER_RUNNING, running);
    deps.onChange?.(running);
  };

  const offRunner = deps.runner.subscribe(refresh);
  const offLock = deps.port.onLock((event) => {
    locked = event.locked;
    refresh();
  });
  refresh();
  return () => {
    offRunner();
    offLock();
  };
}

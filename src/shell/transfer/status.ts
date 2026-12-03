// ステータスバーへの出力（T061。contracts/ui-behavior.md の 5）: 実行中の進捗（`setProgress`）と、状態の項目。
// 取り込み中は、編集できない理由を、項目のツールチップに出す。進捗は、自分が出したものだけを消す（走査などには触らない）。
import { t } from "../../i18n";
import type { StatusStore } from "../status/store";
import type { TransferRunner } from "./runner";

const SCALE = 1000;
const ITEM = { source: "core", id: "transfer" } as const;

export interface TransferStatus {
  /** 編集の抑止が掛かっているか（実行が無くても、作業場を持つあいだは true）。 */
  setLocked(locked: boolean): void;
  dispose(): void;
}

export function bindTransferStatus(deps: {
  runner: Pick<TransferRunner, "current" | "isActive" | "subscribe">;
  status: Pick<StatusStore, "setProgress" | "setItem">;
}): TransferStatus {
  const { runner, status } = deps;
  let locked = false;
  let ownsProgress = false;

  const apply = () => {
    const run = runner.current();
    const active = runner.isActive() && run !== null;

    if (active && run.fraction !== null) {
      status.setProgress({
        done: Math.round(run.fraction * SCALE),
        total: SCALE,
      });
      ownsProgress = true;
    } else if (ownsProgress) {
      status.setProgress(null);
      ownsProgress = false;
    }

    const importing = (active && run.kind === "import") || locked;
    if (!active && !locked) {
      status.setItem(null, ITEM);
      return;
    }
    const text =
      active && run.phase === "cancelling"
        ? t("transfer.cancelling")
        : importing
          ? t("transfer.status.importing")
          : t("transfer.status.exporting");
    status.setItem(
      {
        ...ITEM,
        alignment: "left",
        priority: 50,
        text,
        ...(importing ? { tooltip: t("transfer.status.editBlocked") } : {}),
      },
      ITEM,
    );
  };

  const off = runner.subscribe(apply);
  apply();
  return {
    setLocked(next) {
      if (locked === next) return;
      locked = next;
      apply();
    },
    dispose() {
      off();
      if (ownsProgress) status.setProgress(null);
      status.setItem(null, ITEM);
    },
  };
}

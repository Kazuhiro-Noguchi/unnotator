// 実行中の書き出し・取り込みがあるときの、保存・閉じる・切り替えの確認（T044。contracts/ui-behavior.md の 6）。
// 取り込み中は、保存のコマンドそのものが無効（`lock.ts`）。書き出し中は、保存と切り替えだけ確認を出す。
import { t } from "../../i18n";
import type { TransferRunner } from "./runner";

export interface TransferGuard {
  /** 保存の前。書き出し中なら確認する。進めてよければ true。 */
  beforeSave(): Promise<boolean>;
  /** プロジェクトを閉じる・切り替える・ウィンドウを閉じる前。実行中なら確認し、承諾なら中止して、終わるまで待つ。進めてよければ true。 */
  beforeLeave(): Promise<boolean>;
}

export function createTransferGuard(deps: {
  runner: Pick<TransferRunner, "isActive" | "current" | "cancel">;
  /** 確認（承諾なら true）。 */
  confirm: (message: string) => Promise<boolean>;
}): TransferGuard {
  const { runner } = deps;
  return {
    async beforeSave() {
      if (!runner.isActive() || runner.current()?.kind !== "export")
        return true;
      return deps.confirm(t("transfer.confirm.saveDuringExport"));
    },
    async beforeLeave() {
      if (!runner.isActive()) return true;
      if (!(await deps.confirm(t("transfer.confirm.leave")))) return false;
      // 確認のあいだに終わっていたら、中止するものは無い
      await runner.cancel();
      return true;
    },
  };
}

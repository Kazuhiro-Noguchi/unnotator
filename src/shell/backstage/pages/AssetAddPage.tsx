// アセットの追加（本体の機能。外部のファイル・フォルダをプロジェクトのフォルダへコピーする）。
import type {
  AssetAddDone,
  AssetAddPlan,
  AssetAddPort,
} from "../../transfer/port";

export interface AssetAddDeps {
  port: AssetAddPort;
  /** コピーするファイルを選ぶ（複数）。キャンセルは null。 */
  pickFiles(): Promise<string[] | null>;
  /** コピーするフォルダを選ぶ。キャンセルは null。 */
  pickFolder(): Promise<string | null>;
  /** 終わったあとの通知。 */
  onDone(done: AssetAddDone): void;
}

export type { AssetAddPlan };

export default function AssetAddPage(_props: { deps: AssetAddDeps }) {
  return <div class="asset-add" />;
}

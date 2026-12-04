// 取り込み・書き出しのダイアログ（リボンの「インポート」「エクスポート」から開く）。
// 中身は、本体の組み立て（`provideExportPage` / `provideImportPage`）で渡された部品。
// 閉じても実行は止まらない（実行は `TransferRunner` が持つ）。開き直すと、実行中の表示が見える。

import { exportPageBody, importPageBody } from "../backstage";
import { Dialog } from "../overlays/Dialog";
import { useT } from "../solid";

export default function TransferDialog(props: {
  kind: "import" | "export";
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Dialog
      title={t(
        props.kind === "import"
          ? "transfer.dialog.import"
          : "transfer.dialog.export",
      )}
      onClose={props.onClose}
      wide
    >
      {props.kind === "import" ? importPageBody() : exportPageBody()}
    </Dialog>
  );
}

// 書き出しのタブの組み立て（012）: 形式の一覧・実行（`TransferRunner`）・OS のダイアログ・結果の出力を、本体の部品へ結ぶ。
// App から 1 回だけ呼ぶ。

import { transferHost } from "./host/instance";
import { currentLanguage, t } from "./i18n";
import { commands } from "./ipc";
import { openDirectoryDialog, saveFileDialog } from "./ipc/dialog";
import { provideExportPage } from "./shell/backstage";
import { explorer } from "./shell/explorer/instance";
import type { ExtensionsPort } from "./shell/extensions/port";
import { askConfirm } from "./shell/overlays/confirm";
import { reportProblem } from "./shell/problems";
import { projectData } from "./shell/project-data/instance";
import { notify } from "./shell/services";
import { createTransferPort } from "./shell/transfer/port";
import { createPorterList } from "./shell/transfer/porters";
import { reportRun } from "./shell/transfer/report";
import { createTransferRunner } from "./shell/transfer/runner";
import { dialogFolderPicker } from "./shell/ui-state";

export function installTransferUi(options: {
  port: ExtensionsPort;
  /** サイドバーの拡張機能を開く。 */
  openExtensions: () => void;
}): void {
  const { port } = options;
  const porters = createPorterList({
    list: () => port.list(currentLanguage()),
    granted: async (extId, permission) => {
      const state = await port.permissions(extId);
      return (
        state.declared.includes(permission) &&
        !state.pending.some((p) => p.permission === permission)
      );
    },
  });
  const refresh = () => void porters.refresh().catch(() => {});
  refresh();
  port.onExtensionsChanged(refresh);
  port.onPermissionsChanged(refresh);

  const runner = createTransferRunner({
    port: createTransferPort(),
    host: transferHost,
  });

  provideExportPage({
    porters,
    runner,
    selectedAssetIds: () => {
      const current = explorer.current.get();
      return current === null ? [] : [current.assetId];
    },
    labels: () =>
      projectData
        .labels()
        .filter((label) => !label.hidden)
        .map((label) => ({ id: label.id, name: label.name })),
    pickLocation: async ({ kind, title, extensions }) => {
      try {
        if (kind === "folder") {
          return await openDirectoryDialog({
            directory: true,
            multiple: false,
            title,
            canCreateDirectories: true,
          });
        }
        const names = extensions.map((e) => e.replace(/^\./, ""));
        return await saveFileDialog({
          title,
          filters:
            names.length > 0
              ? [{ name: names.join(", "), extensions: names }]
              : [],
        });
      } catch {
        // OS のダイアログを開けないとき（ブラウザでの開発など）は、パス入力の簡易のダイアログ。
        return dialogFolderPicker.pick({ title });
      }
    },
    confirm: (message) =>
      askConfirm({
        extId: "core",
        name: t("transfer.export.run"),
        message,
        okLabel: undefined,
        cancelLabel: undefined,
      }),
    openExtensions: options.openExtensions,
    onReport: (report, context) =>
      reportRun(report, context, {
        notify,
        problem: reportProblem,
        log: (extId, level, message) =>
          void commands.extHostLog(extId, level, message).catch(() => {}),
      }),
  });
}

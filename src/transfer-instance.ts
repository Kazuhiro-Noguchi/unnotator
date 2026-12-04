// 書き出しのタブの組み立て（012）: 形式の一覧・実行（`TransferRunner`）・OS のダイアログ・結果の出力を、本体の部品へ結ぶ。
// App から 1 回だけ呼ぶ。

import { transferHost } from "./host/instance";
import { currentLanguage, format, t } from "./i18n";
import { commands } from "./ipc";
import {
  openDirectoryDialog,
  openFileDialog,
  openFilesDialog,
  saveFileDialog,
} from "./ipc/dialog";
import {
  provideAssetAddPage,
  provideExportPage,
  provideImportPage,
} from "./shell/backstage";
import { explorer } from "./shell/explorer/instance";
import type { ExtensionsPort } from "./shell/extensions/port";
import { settingsPort } from "./shell/ipc-port";
import { askConfirm } from "./shell/overlays/confirm";
import { reportProblem } from "./shell/problems";
import { projectData } from "./shell/project-data/instance";
import { ctx, notify, statusStore } from "./shell/services";
import type { PickLocation } from "./shell/transfer/common-options";
import { createTransferGuard } from "./shell/transfer/guard";
import { bindTransferLock } from "./shell/transfer/lock";
import { createAssetAddPort, createTransferPort } from "./shell/transfer/port";
import { createPorterList } from "./shell/transfer/porters";
import { createPreflight } from "./shell/transfer/preflight";
import { type ReportContext, reportRun } from "./shell/transfer/report";
import { createTransferRunner, type RunReport } from "./shell/transfer/runner";
import { createSavedOptions } from "./shell/transfer/saved-options";
import { bindTransferStatus } from "./shell/transfer/status";
import { dialogFolderPicker } from "./shell/ui-state";

const transferPort = createTransferPort();

/** 書き出し・取り込みの実行（アプリで 1 つ。同時に 1 つ）。 */
export const transferRunner = createTransferRunner({
  port: transferPort,
  host: transferHost,
});

/** 実行中に、保存・閉じる・切り替えをするときの確認（T044）。 */
export const transferGuard = createTransferGuard({
  runner: transferRunner,
  confirm: (message) =>
    askConfirm({
      extId: "core",
      name: t("backstage.title"),
      message,
      okLabel: undefined,
      cancelLabel: undefined,
    }),
});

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

  const runner = transferRunner;
  const savedOptions = createSavedOptions({
    settings: settingsPort,
    notify: (level, text) => notify(level, text, { source: "core" }),
  });

  // 実行中の進捗と状態をステータスバーへ。取り込み中は、編集・保存・切り替えを止める（`transferRunning`）。理由は項目に出す。
  const status = bindTransferStatus({ runner, status: statusStore });
  bindTransferLock({
    ctx,
    runner,
    port: transferPort,
    onChange: (running) => status.setLocked(running),
  });

  const pickLocation: PickLocation = async ({ kind, title, extensions }) => {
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
  };

  const onReport = (report: RunReport, context: ReportContext): void =>
    reportRun(report, context, {
      notify,
      problem: reportProblem,
      log: (extId, level, message) =>
        void commands.extHostLog(extId, level, message).catch(() => {}),
    });

  provideAssetAddPage({
    port: createAssetAddPort(),
    pickFiles: async () => {
      try {
        return await openFilesDialog({
          title: t("assetAdd.pickFiles"),
          multiple: true,
          directory: false,
        });
      } catch {
        return null;
      }
    },
    pickFolder: async () => {
      try {
        return await openDirectoryDialog({
          directory: true,
          multiple: false,
          title: t("assetAdd.pickFolder"),
          canCreateDirectories: false,
        });
      } catch {
        return null;
      }
    },
    onDone: (done) =>
      notify(
        "info",
        format(t("assetAdd.result"), {
          added: String(done.added),
          existing: String(done.existing),
          renamed: String(done.renamed),
          skipped: String(done.skipped),
          overwritten: String(done.overwritten),
          rejected: String(done.rejected.length),
        }),
        { source: "core" },
      ),
  });

  provideImportPage({
    porters,
    runner,
    pickLocation: async ({ kind, title, extensions }) => {
      try {
        if (kind === "folder") {
          return await openDirectoryDialog({
            directory: true,
            multiple: false,
            title,
            canCreateDirectories: false,
          });
        }
        const names = extensions.map((e) => e.replace(/^\./, ""));
        return await openFileDialog({
          title,
          multiple: false,
          directory: false,
          filters:
            names.length > 0
              ? [{ name: names.join(", "), extensions: names }]
              : [],
        });
      } catch {
        return dialogFolderPicker.pick({ title });
      }
    },
    savedOptions,
    openExtensions: options.openExtensions,
    onReport,
  });

  provideExportPage({
    porters,
    preflight: createPreflight({ port: transferPort }),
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
    pickLocation,
    savedOptions,
    confirm: (message) =>
      askConfirm({
        extId: "core",
        name: t("transfer.export.run"),
        message,
        okLabel: undefined,
        cancelLabel: undefined,
      }),
    openExtensions: options.openExtensions,
    onReport,
  });
}

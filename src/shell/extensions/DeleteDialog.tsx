// 拡張機能のアンインストールの確認（011 T040。R7・R15）。
// 「Python の環境も削除する」は、Python を使う拡張機能（`python.spawn` を宣言したもの）にだけ出す。既定はオン。
// プロジェクトのデータは消えないことを、文で示す（憲章 IV）。
import { createSignal, Show } from "solid-js";
import { format } from "../../i18n";
import { Icon } from "../Icon";
import { Dialog } from "../overlays/Dialog";
import { useT } from "../solid";
import type { ExtensionRow } from "./store";

export function usesPython(row: ExtensionRow): boolean {
  return row.permissions.some((p) => p.permission === "python.spawn");
}

export function DeleteDialog(props: {
  row: ExtensionRow;
  onConfirm: (removePythonEnv: boolean) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const python = usesPython(props.row);
  const [removeEnv, setRemoveEnv] = createSignal(true);
  return (
    <Dialog title={t("extensions.delete.title")} onClose={props.onCancel}>
      <div class="delete-dialog">
        <p>
          {format(t("extensions.delete.message"), {
            name: props.row.name,
            version: props.row.version,
          })}
        </p>
        <p class="delete-project-data">{t("extensions.delete.projectData")}</p>
        <Show when={python}>
          <label class="delete-env-label">
            <input
              type="checkbox"
              class="delete-env"
              checked={removeEnv()}
              onChange={(event) => setRemoveEnv(event.currentTarget.checked)}
            />
            <span>{t("extensions.delete.pythonEnv")}</span>
          </label>
        </Show>
        <div class="dialog-actions">
          <button
            type="button"
            class="button uninstall delete-confirm"
            onClick={() => props.onConfirm(python && removeEnv())}
          >
            <Icon name="$(delete)" size={14} />
            {t("extensions.delete.confirm")}
          </button>
          <button
            type="button"
            class="button delete-cancel"
            onClick={props.onCancel}
          >
            {t("dialog.cancel")}
          </button>
        </div>
      </div>
    </Dialog>
  );
}

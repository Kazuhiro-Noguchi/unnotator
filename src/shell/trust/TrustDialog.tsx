// 信頼の選択のダイアログ（011 T059。ui-behavior.md の 3）。操作を止める。
// 既定・Esc・閉じるは「制限モードで開く」。選ぶまで制限中。文言は固定で、拡張機能の入力を含まない。
import { Show } from "solid-js";
import { Dialog } from "../overlays/Dialog";
import { fromStore, useT } from "../solid";
import type { TrustStore } from "./store";

/** パスの最後の名前（区切りは `/` と `\`）。 */
function folderName(path: string): string {
  const parts = path.split(/[\\/]+/).filter((part) => part !== "");
  return parts[parts.length - 1] ?? path;
}

export function TrustDialog(props: { store: TrustStore }) {
  const t = useT();
  const state = fromStore(props.store.state, props.store.subscribe);
  return (
    <Show when={state().asking ? state().folder : null}>
      {(folder) => (
        <Dialog
          title={t("trust.dialog.title")}
          onClose={() => props.store.dismiss()}
        >
          <div class="trust-dialog">
            <p class="trust-folder">
              <strong>{folderName(folder())}</strong>
              <br />
              <code class="trust-folder-path" title={t("trust.dialog.folder")}>
                {folder()}
              </code>
            </p>
            <p>{t("trust.dialog.body")}</p>
            <p class="trust-detail">{t("trust.dialog.detail")}</p>
            <div class="dialog-actions">
              <button
                type="button"
                class="button primary"
                ref={(el) => queueMicrotask(() => el.focus())}
                onClick={() => props.store.dismiss()}
              >
                {t("trust.dialog.restricted")}
              </button>
              <button
                type="button"
                class="button"
                onClick={() => void props.store.trust()}
              >
                {t("trust.dialog.trust")}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </Show>
  );
}

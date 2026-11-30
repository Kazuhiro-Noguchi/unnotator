import { For, Show } from "solid-js";
import { format } from "../../i18n";
import { PermissionRow } from "../extensions/PermissionRow";
import { useT } from "../solid";
import { consentRequest } from "./consent";
import { Dialog } from "./Dialog";

/** 拡張機能が未同意の権限を使おうとしたときの確認。描くのはホストで、文言はホストが決める。 */
export function ConsentDialog() {
  const t = useT();
  return (
    <Show when={consentRequest()}>
      {(request) => (
        <Dialog
          title={t("host.consent.title")}
          onClose={() => request().resolve(false)}
        >
          <p>{format(t("host.consent.body"), { name: request().name })}</p>
          <ul class="consent-list">
            <For each={request().permissions}>
              {(item) => (
                <PermissionRow
                  permission={item.permission}
                  risk={item.risk ?? (item.warning ? "network" : "normal")}
                />
              )}
            </For>
          </ul>
          <div class="dialog-actions">
            <button
              type="button"
              class="button primary"
              onClick={() => request().resolve(true)}
            >
              {t("host.consent.allow")}
            </button>
            <button
              type="button"
              class="button"
              onClick={() => request().resolve(false)}
            >
              {t("host.consent.deny")}
            </button>
          </div>
        </Dialog>
      )}
    </Show>
  );
}

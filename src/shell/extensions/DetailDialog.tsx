// 拡張機能の詳細のダイアログ（導入のダイアログと同じ見た目）。名前・版・説明・発行元・権限・有効 / 無効・アンインストール。
// 文字は、ストアが `sanitizeText` を通した行の値だけを、文字として出す。権限の許可 / 取り消しは `PermissionsPanel` で、その場でできる。
import { createSignal, For, Show } from "solid-js";
import { format } from "../../i18n";
import { Icon } from "../Icon";
import { Dialog } from "../overlays/Dialog";
import { useT } from "../solid";
import { ExtensionIcon } from "./ExtensionIcon";
import { Markdown } from "./markdown";
import { PermissionsPanel } from "./PermissionsPanel";
import type { ExtensionsPort } from "./port";
import type { ExtensionRow } from "./store";

type DetailTab = "detail" | "changelog" | "permissions" | "properties";

export function DetailDialog(props: {
  row: ExtensionRow;
  port: ExtensionsPort;
  onClose: () => void;
  /** 有効 / 無効のスイッチ（右上。[アンインストール] の左）。結果（一覧の読み直し）が来るまで、見た目は今の状態のまま。 */
  onToggle?: ((row: ExtensionRow) => void) | undefined;
  busy?: boolean | undefined;
  /** 有効にできない理由があるとき（依存の不足・版の不一致・問題）は、false。 */
  canToggle?: boolean | undefined;
  /** 右上の [アンインストール]。 */
  onDelete?: ((row: ExtensionRow) => void) | undefined;
}) {
  const t = useT();
  const [tab, setTab] = createSignal<DetailTab>("detail");
  const tabs: { id: DetailTab; label: () => string }[] = [
    { id: "detail", label: () => t("extensions.detail.tab.detail") },
    { id: "changelog", label: () => t("extensions.detail.tab.changelog") },
    { id: "permissions", label: () => t("extensions.detail.tab.permissions") },
    { id: "properties", label: () => t("extensions.detail.tab.properties") },
  ];
  return (
    <Dialog title={t("extensions.detail.title")} onClose={props.onClose}>
      <div class="extension-detail" data-screen="detail">
        <div class="extension-detail-head">
          <ExtensionIcon extId={props.row.id} icon={props.row.icon} size={64} />
          <div class="extension-detail-titles">
            <h3 class="install-name">{props.row.name}</h3>
            <p class="extension-detail-meta">
              <span class="extension-detail-publisher">
                {props.row.publisher ?? t("extensions.list.publisherNone")}
              </span>
              <span class="extension-detail-sep" aria-hidden="true">
                |
              </span>
              <span class="extension-detail-version">{props.row.version}</span>
            </p>
          </div>
          <div class="extension-detail-actions">
            <Show when={props.onToggle}>
              <label class="toggle-label">
                <input
                  type="checkbox"
                  role="switch"
                  class="toggle-switch extension-switch"
                  aria-checked={props.row.status === "enabled"}
                  aria-label={format(t("extensions.list.enableSwitch"), {
                    name: props.row.name,
                  })}
                  checked={props.row.status === "enabled"}
                  disabled={props.canToggle === false || props.busy === true}
                  onChange={(event) => {
                    event.currentTarget.checked =
                      props.row.status === "enabled";
                    props.onToggle?.(props.row);
                  }}
                />
                <span>
                  {props.row.status === "enabled"
                    ? t("extensions.status.enabled")
                    : t("extensions.status.disabled")}
                </span>
              </label>
            </Show>
            <Show when={props.onDelete}>
              <button
                type="button"
                class="button uninstall extension-delete"
                onClick={() => props.onDelete?.(props.row)}
              >
                <Icon name="$(delete)" size={14} />
                {t("extensions.detail.delete")}
              </button>
            </Show>
          </div>
          <Show when={props.row.description}>
            <p class="extension-detail-summary">{props.row.description}</p>
          </Show>
        </div>
        <div class="tab-strip extension-detail-tabs" role="tablist">
          <For each={tabs}>
            {(item) => (
              <button
                type="button"
                role="tab"
                data-tab={item.id}
                aria-selected={tab() === item.id}
                onClick={() => setTab(item.id)}
              >
                {item.label()}
              </button>
            )}
          </For>
        </div>
        <div class="extension-detail-body" role="tabpanel" data-tab={tab()}>
          <Show when={tab() === "detail"}>
            <Show
              when={props.row.readme}
              fallback={
                <p class="panel-empty">
                  {t("extensions.detail.noDescription")}
                </p>
              }
            >
              {(source) => <Markdown source={source()} />}
            </Show>
          </Show>
          <Show when={tab() === "changelog"}>
            <Show
              when={props.row.changelog}
              fallback={
                <p class="panel-empty">{t("extensions.detail.noChangelog")}</p>
              }
            >
              {(source) => <Markdown source={source()} />}
            </Show>
          </Show>
          <Show when={tab() === "permissions"}>
            <PermissionsPanel port={props.port} extId={props.row.id} />
          </Show>
          <Show when={tab() === "properties"}>
            <dl class="install-facts">
              <dt>ID</dt>
              <dd>{props.row.id}</dd>
              <dt>{t("extensions.install.version")}</dt>
              <dd>{props.row.version}</dd>
              <dt>{t("extensions.install.publisher")}</dt>
              <dd>
                {props.row.publisher ?? t("extensions.list.publisherNone")}
              </dd>
              <dt>{t("extensions.detail.prop.status")}</dt>
              <dd>
                {props.row.status === "enabled"
                  ? t("extensions.status.enabled")
                  : t("extensions.status.disabled")}
              </dd>
            </dl>
          </Show>
        </div>
      </div>
    </Dialog>
  );
}

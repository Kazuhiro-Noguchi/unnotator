// サイドバー「推奨」の節（011 T046）。プロジェクトが `.unnotator/extensions.json` で推奨する拡張機能の案内。
// 何も自動では起きない（FR-013）。行のボタンは、利用者が押したときだけ働く。
//   [導入…]: ファイル選択（導入の確認のダイアログ）を開くだけ。発行元の確認・権限の選択は、ダイアログが通常どおり求める。
//   [有効にする]: `setEnabled` だけ。権限の同意は取らない（実行時の確認は別に出る）。
//   [閉じる]: 案内を閉じた記録だけを書く。
// ID・範囲は、ストアが `sanitizeText` を通した値を、通常の挿入（textContent）で出す。
import { For, Show } from "solid-js";
import { format, type MessageKey } from "../../i18n";
import { useT } from "../solid";
import type { Notify } from "./ExtensionList";
import type { ExtensionsPort } from "./port";
import type {
  RecommendationItem,
  RecommendationStore,
} from "./recommendations";

const KIND_KEY: Record<RecommendationItem["kind"], MessageKey> = {
  missing: "extensions.recommendations.kind.missing",
  disabled: "extensions.recommendations.kind.disabled",
  version_mismatch: "extensions.recommendations.kind.version_mismatch",
};

export function RecommendationsSection(props: {
  store: RecommendationStore;
  port?: ExtensionsPort | undefined;
  /** [導入…]: ファイル選択を開く。 */
  onInstall: () => void;
  /** [有効にする] のあとに、一覧を読み直す。 */
  onChanged?: (() => void) | undefined;
  notify?: Notify | undefined;
}) {
  const t = useT();

  async function enable(id: string): Promise<void> {
    const port = props.port;
    if (!port) return;
    try {
      await port.setEnabled(id, true);
    } catch {
      props.notify?.("error", t("extensions.list.toggleFailed"));
    } finally {
      props.onChanged?.();
    }
  }

  const visible = () =>
    props.store.phase() === "unreadable" ||
    props.store.items().length > 0 ||
    props.store.dismissedCount() > 0;

  return (
    <Show when={visible()}>
      <section
        class="recommendations"
        aria-label={t("extensions.recommendations.title")}
      >
        <h3 class="recommendations-title">
          {t("extensions.recommendations.title")}
        </h3>
        <Show
          when={props.store.phase() !== "unreadable"}
          fallback={
            <p class="recommendations-unreadable" role="status">
              {t("extensions.recommendations.unreadable")}
            </p>
          }
        >
          <Show when={props.store.items().length > 0}>
            <p class="recommendations-hint">
              {t("extensions.recommendations.hint")}
            </p>
          </Show>
          <ul class="recommendations-list">
            <For each={props.store.items()}>
              {(item) => (
                <li
                  class="recommendation-row"
                  data-recommendation-id={item.id}
                  data-kind={item.kind}
                >
                  <span class="recommendation-name">{item.id}</span>
                  <span class="recommendation-kind">
                    {t(KIND_KEY[item.kind])}
                  </span>
                  <span class="recommendation-range">
                    {format(t("extensions.recommendations.range"), {
                      range: item.range,
                    })}
                  </span>
                  <div class="recommendation-actions">
                    <Show
                      when={item.kind === "disabled"}
                      fallback={
                        <button
                          type="button"
                          class="button recommendation-install"
                          onClick={props.onInstall}
                        >
                          {t("extensions.recommendations.install")}
                        </button>
                      }
                    >
                      <button
                        type="button"
                        class="button recommendation-enable"
                        onClick={() => void enable(item.id)}
                      >
                        {t("extensions.recommendations.enable")}
                      </button>
                    </Show>
                    <button
                      type="button"
                      class="button recommendation-dismiss"
                      onClick={() => void props.store.dismiss(item.id)}
                    >
                      {t("extensions.recommendations.dismiss")}
                    </button>
                  </div>
                </li>
              )}
            </For>
          </ul>
          <Show when={props.store.dismissedCount() > 0}>
            <button
              type="button"
              class="button recommendations-restore"
              onClick={() => void props.store.restoreDismissed()}
            >
              {t("extensions.recommendations.restore")} (
              {props.store.dismissedCount()})
            </button>
          </Show>
        </Show>
      </section>
    </Show>
  );
}

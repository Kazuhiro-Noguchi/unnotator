// サイドバーの帯（011 T059。ui-behavior.md の 4）。制限中だけ出る。
// 文言は固定。拡張機能の入力（名前・説明など）は入れない（偽装できない）。
import { createMemo, Show } from "solid-js";
import { format } from "../../i18n";
import { fromStore, useT } from "../solid";
import { isRestricted, type TrustStore } from "./store";

export function RestrictedBanner(props: { store: TrustStore }) {
  const t = useT();
  const state = fromStore(props.store.state, props.store.subscribe);
  const blocked = createMemo(() => {
    let total = 0;
    for (const count of state().blocked.values()) total += count;
    return total;
  });
  return (
    <Show when={isRestricted(state())}>
      <div class="restricted-banner" role="note">
        <p class="restricted-text">{t("trust.banner.text")}</p>
        <Show when={blocked() > 0}>
          <p class="restricted-blocked">
            {format(t("trust.banner.blocked"), { count: blocked() })}
          </p>
        </Show>
        <button
          type="button"
          class="button primary"
          onClick={() => void props.store.trust()}
        >
          {t("trust.banner.trust")}
        </button>
      </div>
    </Show>
  );
}

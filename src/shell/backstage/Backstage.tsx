import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Icon } from "../Icon";
import { Dialog } from "../overlays/Dialog";
import { backstage, ctx } from "../services";
import { useLanguage, useT } from "../solid";
import { resolveTitle } from "../title";
import { backstagePage, setBackstagePage } from "../ui-state";
import { registerCoreBackstage } from "./core";
import type { BackstageEntry } from "./registry";

registerCoreBackstage(backstage);

/** 登録簿とコンテキスト（when 式）の変化に追従する、タブの一覧。 */
function useEntries() {
  const [entries, setEntries] = createSignal<BackstageEntry[]>(
    backstage.list(),
  );
  let watch = ctx.watch(
    () => backstage.list(),
    (list) => setEntries(list),
  );
  const off = backstage.subscribe(() => {
    // 登録が変わると、読むキーも変わりうるので、見張りを作り直す。
    watch.dispose();
    watch = ctx.watch(
      () => backstage.list(),
      (list) => setEntries(list),
    );
    setEntries(watch.value);
  });
  onCleanup(() => {
    off();
    watch.dispose();
  });
  return entries;
}

/** ファイルタブ（Backstage）。左にタブの一覧、右に選んだタブの中身。 */
export default function Backstage(props: { onClose: () => void }) {
  const t = useT();
  const language = useLanguage();
  const entries = useEntries();
  const current = createMemo(() => {
    const list = entries();
    const selected = list.find((e) => e.page.id === backstagePage());
    if (selected?.enabled) return selected;
    return (
      list.find((e) => e.page.id === "open" && e.enabled) ??
      list.find((e) => e.enabled)
    );
  });
  return (
    <Dialog title={t("backstage.title")} onClose={props.onClose} wide>
      <div class="backstage">
        <div
          class="backstage-tabs"
          role="tablist"
          aria-label={t("backstage.pages")}
        >
          <For each={entries()}>
            {(entry) => {
              // 理由は、タブが理由を宣言しているときだけ出す（取り込み・書き出しは、グレーアウトだけ）。
              const reason = () =>
                entry.page.reason
                  ? resolveTitle(entry.page.reason, language())
                  : undefined;
              return (
                <>
                  <button
                    type="button"
                    role="tab"
                    class="backstage-entry backstage-tab"
                    aria-selected={current()?.page.id === entry.page.id}
                    disabled={!entry.enabled}
                    title={entry.enabled ? undefined : reason()}
                    onClick={() => setBackstagePage(entry.page.id)}
                  >
                    <Icon name={entry.page.icon} size={18} />
                    <span>{resolveTitle(entry.page.title, language())}</span>
                  </button>
                  <Show when={!entry.enabled && reason()}>
                    <p class="backstage-reason">{reason()}</p>
                  </Show>
                </>
              );
            }}
          </For>
        </div>
        <div class="backstage-body" role="tabpanel">
          <Show when={current()} keyed>
            {(entry) => entry.page.page()}
          </Show>
        </div>
      </div>
    </Dialog>
  );
}

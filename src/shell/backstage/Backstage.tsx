import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Icon } from "../Icon";
import { Dialog } from "../overlays/Dialog";
import { backstage, commands, ctx, recentProjects } from "../services";
import { useLanguage, useT } from "../solid";
import { resolveTitle } from "../title";
import { backstagePage, setBackstageOpen, setBackstagePage } from "../ui-state";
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

/** 右の列。最近開いたプロジェクト（どのタブを開いていても出す）。 */
function RecentProjects() {
  const t = useT();
  return (
    <div class="backstage-recent">
      <h3>{t("backstage.recent")}</h3>
      <Show
        when={recentProjects().length > 0}
        fallback={<p>{t("recent.none")}</p>}
      >
        <For each={recentProjects()}>
          {(path) => (
            <button
              type="button"
              class="backstage-entry"
              title={path}
              onClick={() => {
                setBackstageOpen(false);
                void commands.execute("core.project.openRecent", path);
              }}
            >
              <Icon name="$(recent)" size={16} />
              <span class="backstage-path">{path}</span>
            </button>
          )}
        </For>
      </Show>
    </div>
  );
}

/**
 * ファイルタブ（Backstage）。左に項目の一覧（押すとコマンドを実行する項目と、選ぶとページを出すタブ）、
 * 中央に選んだタブのページ、右に最近開いたプロジェクト。
 */
export default function Backstage(props: { onClose: () => void }) {
  const t = useT();
  const language = useLanguage();
  const entries = useEntries();
  /** 選んでいるタブ。未選択・押せない状態なら、選べる最初のタブ（無ければ無し）。 */
  const current = createMemo(() => {
    const tabs = entries().filter((e) => e.enabled && e.page.page);
    return tabs.find((e) => e.page.id === backstagePage()) ?? tabs[0];
  });
  return (
    <Dialog title={t("backstage.title")} onClose={props.onClose} wide>
      <div class="backstage">
        <nav class="backstage-tabs" aria-label={t("backstage.pages")}>
          <For each={entries()}>
            {(entry) => {
              // 理由は、項目が理由を宣言しているときだけ出す（コアは、グレーアウトだけ）。
              const reason = () =>
                entry.page.reason
                  ? resolveTitle(entry.page.reason, language())
                  : undefined;
              const label = () => (
                <>
                  <Icon name={entry.page.icon} size={18} />
                  <span>{resolveTitle(entry.page.title, language())}</span>
                </>
              );
              const action = entry.page.action;
              return (
                <>
                  {action !== undefined ? (
                    <button
                      type="button"
                      class="backstage-entry backstage-action"
                      disabled={!entry.enabled}
                      title={entry.enabled ? undefined : reason()}
                      onClick={() => {
                        setBackstageOpen(false);
                        void commands.execute(action);
                      }}
                    >
                      {label()}
                    </button>
                  ) : (
                    <button
                      type="button"
                      role="tab"
                      class="backstage-entry backstage-tab"
                      aria-selected={current()?.page.id === entry.page.id}
                      disabled={!entry.enabled}
                      title={entry.enabled ? undefined : reason()}
                      onClick={() => setBackstagePage(entry.page.id)}
                    >
                      {label()}
                    </button>
                  )}
                  <Show when={!entry.enabled && reason()}>
                    <p class="backstage-reason">{reason()}</p>
                  </Show>
                </>
              );
            }}
          </For>
        </nav>
        <div class="backstage-body" role="tabpanel">
          <Show
            when={current()}
            keyed
            fallback={<p class="backstage-empty">{t("backstage.empty")}</p>}
          >
            {(entry) => entry.page.page?.()}
          </Show>
        </div>
        <RecentProjects />
      </div>
    </Dialog>
  );
}

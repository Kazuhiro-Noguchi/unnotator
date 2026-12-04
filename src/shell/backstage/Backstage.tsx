import { createSignal, For, onCleanup, Show } from "solid-js";
import { Icon } from "../Icon";
import { Dialog } from "../overlays/Dialog";
import { backstage, commands, ctx, recentProjects } from "../services";
import { useLanguage, useT } from "../solid";
import { resolveTitle } from "../title";
import { setBackstageOpen } from "../ui-state";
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

/** 右の列。最近開いたプロジェクト（常に出す）。 */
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
 * ファイルタブ（Backstage）。2 列。左に、押すとコマンドを実行して閉じる項目（新規・開く・保存・名前をつけて保存）、
 * 右に最近開いたプロジェクト（常に出す）。取り込み・書き出しは、リボンのボタンから開くダイアログ。
 * 登録簿に `page` 型の項目があれば（014 など）、右の列の最近開いたプロジェクトの上に描く。コアは登録しない。
 */
export default function Backstage(props: { onClose: () => void }) {
  const t = useT();
  const language = useLanguage();
  const entries = useEntries();
  const pages = () => entries().filter((e) => e.enabled && e.page.page);
  return (
    <Dialog title={t("backstage.title")} onClose={props.onClose} wide>
      <div class="backstage">
        <nav class="backstage-tabs">
          <For each={entries().filter((e) => e.page.action !== undefined)}>
            {(entry) => {
              const action = entry.page.action as string;
              // 理由は、項目が理由を宣言しているときだけ出す（コアは、グレーアウトだけ）。
              const reason = () =>
                entry.page.reason
                  ? resolveTitle(entry.page.reason, language())
                  : undefined;
              return (
                <>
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
        </nav>
        <div class="backstage-body">
          <For each={pages()}>
            {(entry) => (
              <div class="backstage-pages">{entry.page.page?.()}</div>
            )}
          </For>
          <RecentProjects />
        </div>
      </div>
    </Dialog>
  );
}

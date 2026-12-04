import { For, Show } from "solid-js";
import type { MessageKey } from "../../../i18n";
import { Icon } from "../../Icon";
import { commands, ctx, recentProjects } from "../../services";
import { fromContext, useLanguage, useT } from "../../solid";
import { resolveTitle } from "../../title";
import { setBackstageOpen } from "../../ui-state";

/** コマンドを実行するボタン。押せないときは、理由を `title` と近くの文に出す。 */
function CommandButton(props: { id: string }) {
  const t = useT();
  const language = useLanguage();
  const state = fromContext(ctx, () => commands.availability(props.id)());
  const spec = () => commands.get(props.id);
  const label = () =>
    spec() ? resolveTitle(spec()?.title ?? {}, language()) : props.id;
  const reason = () => {
    const current = state();
    if (current.enabled) return undefined;
    return current.reason === "condition"
      ? t("backstage.needsProject")
      : t("backstage.unavailable");
  };
  return (
    <>
      <button
        type="button"
        class="button primary"
        disabled={!state().enabled}
        title={reason()}
        onClick={() => {
          setBackstageOpen(false);
          void commands.execute(props.id);
        }}
      >
        {label()}
      </button>
      <Show when={reason()}>
        <p class="backstage-reason">{reason()}</p>
      </Show>
    </>
  );
}

/** 新規・保存・名前をつけて保存のタブ。説明と、コマンドを実行するボタン。 */
export function CommandPage(props: { id: string; description: MessageKey }) {
  const t = useT();
  return (
    <div class="backstage-command">
      <p class="backstage-description">{t(props.description)}</p>
      <CommandButton id={props.id} />
    </div>
  );
}

/** 開くタブ。開くボタンと、最近のプロジェクトの一覧。 */
export function OpenPage() {
  const t = useT();
  return (
    <div class="backstage-open">
      <p class="backstage-description">{t("backstage.open.description")}</p>
      <CommandButton id="core.project.open" />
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
    </div>
  );
}

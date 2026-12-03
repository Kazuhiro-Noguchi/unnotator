import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { Icon } from "../Icon";
import { layout, views } from "../services";
import { fromStore, useLanguage, useT } from "../solid";
import { resolveTitle } from "../title";
import { EmptyState } from "./EmptyState";
import type { ViewLocation } from "./views";

/** 配置か登録簿のどちらかが変わったら知らせる購読。 */
function subscribeLayoutAndViews(listener: () => void): () => void {
  const offViews = views.subscribe(listener);
  const offLayout = layout.subscribe(listener);
  return () => {
    offViews();
    offLayout();
  };
}

/** サイドバー。選択中の入口のビューを出す。 */
export function PrimarySidebar(props: { width: number }) {
  const t = useT();
  const language = useLanguage();
  const view = fromStore(
    () => views.get(layout.get().primarySidebar.view),
    subscribeLayoutAndViews,
  );
  return (
    <aside
      class="panel"
      data-region="primarySidebar"
      aria-label={t("region.primarySidebar")}
      style={{ width: `${props.width}px`, flex: "none" }}
    >
      <Show when={view()}>
        {(v) => (
          <>
            <div class="panel-header">
              <span class="panel-title">
                {resolveTitle(v().title, language())}
              </span>
              <Show when={v().headerActions}>
                {(actions) => <span class="panel-actions">{actions()()}</span>}
              </Show>
            </div>
            <div class="panel-body">{v().render()}</div>
          </>
        )}
      </Show>
    </aside>
  );
}

/** タブつきのパネルの共通部分（プロパティ・ボトムパネル）。 */
function TabbedPanel(props: {
  region: "secondarySidebar" | "bottom";
  location: ViewLocation;
  label: string;
  selected: () => string;
  onSelect: (id: string) => void;
  style: Record<string, string>;
}) {
  const t = useT();
  const language = useLanguage();
  const list = fromStore(() => views.list(props.location), views.subscribe);
  let tabList: HTMLDivElement | undefined;
  const [overflow, setOverflow] = createSignal(false);
  const [menuOpen, setMenuOpen] = createSignal(false);
  // タブが列に収まらないとき（右端の操作が幅を取る場合を含む）だけ、一覧のメニューを出す。
  const measure = () => {
    if (!tabList) return;
    setOverflow(tabList.scrollWidth > tabList.clientWidth + 1);
  };
  onMount(() => {
    measure();
    if (typeof ResizeObserver === "undefined" || !tabList) return;
    const observer = new ResizeObserver(measure);
    observer.observe(tabList);
    onCleanup(() => observer.disconnect());
  });
  const onDocumentClick = (e: MouseEvent) => {
    if (!(e.target as Element | null)?.closest(".tab-overflow"))
      setMenuOpen(false);
  };
  onMount(() => {
    document.addEventListener("click", onDocumentClick);
    onCleanup(() => document.removeEventListener("click", onDocumentClick));
  });
  const current = fromStore(
    () => views.get(props.selected()),
    subscribeLayoutAndViews,
  );
  return (
    <section
      class="panel"
      data-region={props.region}
      aria-label={props.label}
      style={props.style}
    >
      <div class="tab-strip">
        <div class="tab-list" role="tablist" ref={tabList}>
          <For each={list()}>
            {(view) => (
              <button
                type="button"
                role="tab"
                data-tab={view.id}
                aria-selected={props.selected() === view.id}
                onClick={() => props.onSelect(view.id)}
              >
                {resolveTitle(view.title, language())}
              </button>
            )}
          </For>
        </div>
        <Show when={overflow()}>
          <div class="tab-overflow">
            <button
              type="button"
              class="button icon-button"
              aria-label={t("panel.tabs.more")}
              title={t("panel.tabs.more")}
              aria-haspopup="menu"
              aria-expanded={menuOpen()}
              onClick={() => setMenuOpen(!menuOpen())}
            >
              <Icon name="$(chevron-down)" size={16} />
            </button>
            <Show when={menuOpen()}>
              <div class="tab-overflow-menu" role="menu">
                <For each={list()}>
                  {(view) => (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={props.selected() === view.id}
                      onClick={() => {
                        props.onSelect(view.id);
                        setMenuOpen(false);
                      }}
                    >
                      {resolveTitle(view.title, language())}
                    </button>
                  )}
                </For>
              </div>
            </Show>
          </div>
        </Show>
        <Show when={current()?.headerActions}>
          {(actions) => <span class="tab-actions">{actions()()}</span>}
        </Show>
      </div>
      <div class="panel-body" role="tabpanel">
        {current()?.render()}
      </div>
    </section>
  );
}

export function SecondarySidebar(props: { width: number }) {
  const t = useT();
  const state = fromStore(layout.get, layout.subscribe);
  return (
    <TabbedPanel
      region="secondarySidebar"
      location="secondarySidebar"
      label={t("region.secondarySidebar")}
      selected={() => state().secondarySidebar.tab}
      onSelect={(id) => layout.selectSecondarySidebarTab(id)}
      style={{ width: `${props.width}px`, flex: "none" }}
    />
  );
}

export function BottomPanel(props: { height: number }) {
  const t = useT();
  const state = fromStore(layout.get, layout.subscribe);
  return (
    <TabbedPanel
      region="bottom"
      location="panel"
      label={t("region.bottom")}
      selected={() => state().bottom.tab}
      onSelect={(id) => layout.selectBottomTab(id)}
      style={{ height: `${props.height}px`, flex: "none" }}
    />
  );
}

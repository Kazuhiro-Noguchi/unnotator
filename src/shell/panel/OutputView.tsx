// ボトムパネル「出力」（contracts/ui-behavior.md の 5）。
// すべての行を時刻順にまとめて出す。絞り込みは、発生元の範囲・レベルの下限・文字列の検索の 3 つだけ。
// 行はテキストとして出す（`innerHTML` を使わない）。
import { For, onMount, Show } from "solid-js";
import type { ExtensionStore } from "../extensions/store";
import { Icon } from "../Icon";
import { useT } from "../solid";
import { extensionName } from "./names";
import {
  APP_LOG_ID,
  type OutputLineView,
  type OutputStore,
  SCOPE_ALL,
  SCOPE_APP,
  SCOPE_EXTENSIONS,
} from "./output";

/** 出力の文言。出力は翻訳しない（ログは原文のまま）ので、i18n を通さず、ここにまとめる。 */
const TEXT = {
  clear: "Clear",
  source: "Source",
  search: "Search",
  loadError: "Failed to load the output.",
} as const;

/** 行の時刻（端末のローカル時間。`HH:MM:SS.mmm`）。 */
export function formatTime(atMs: number): string {
  const d = new Date(atMs);
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

export interface OutputViewProps {
  store: OutputStore;
  extensions: ExtensionStore;
}

/** 出力のツールバー（範囲・検索・消去）。パネルのタブの列の右端に出す。 */
export function OutputToolbar(props: OutputViewProps) {
  const store = () => props.store;
  const extensionOptions = () => {
    const rows = props.extensions.rows();
    const known = rows.map((row) => ({ id: row.id, name: row.name }));
    const selected = store().scope();
    const special = [SCOPE_ALL, SCOPE_APP, SCOPE_EXTENSIONS];
    if (!special.includes(selected) && !known.some((o) => o.id === selected)) {
      known.push({ id: selected, name: extensionName(rows, selected) });
    }
    return known;
  };
  const nameOf = (id: string) => extensionName(props.extensions.rows(), id);
  return (
    <div class="output-toolbar">
      <select
        class="output-scope"
        aria-label={TEXT.source}
        value={store().scope()}
        onChange={(e) => void store().setScope(e.currentTarget.value)}
      >
        <option value={SCOPE_ALL} selected={store().scope() === SCOPE_ALL}>
          All
        </option>
        <option value={SCOPE_APP} selected={store().scope() === SCOPE_APP}>
          App
        </option>
        <option
          value={SCOPE_EXTENSIONS}
          selected={store().scope() === SCOPE_EXTENSIONS}
        >
          All extensions
        </option>
        <For each={extensionOptions()}>
          {(option) => (
            <option value={option.id} selected={store().scope() === option.id}>
              {option.name}
            </option>
          )}
        </For>
      </select>
      <input
        type="search"
        class="output-search"
        aria-label={TEXT.search}
        placeholder={TEXT.search}
        value={store().query()}
        onInput={(e) => store().setQuery(e.currentTarget.value)}
      />
      <button
        type="button"
        class="button icon-button output-clear"
        aria-label={TEXT.clear}
        title={TEXT.clear}
        onClick={() => store().clear()}
      >
        <Icon name="$(delete)" size={16} />
      </button>
    </div>
  );
}

export function OutputView(
  props: Pick<OutputViewProps, "store" | "extensions">,
) {
  const t = useT();
  // 表示するたびに読み直す（起動の直後に出たログを、通知の購読が間に合わずに逃さない）。
  onMount(() => void props.store.refresh());
  const store = () => props.store;
  const nameOf = (id: string) => extensionName(props.extensions.rows(), id);
  /** 行の発生元の表示。 */
  const originLabel = (line: OutputLineView): string => {
    if (line.origin === "app") {
      return line.extId === APP_LOG_ID ? "App" : `App › ${nameOf(line.extId)}`;
    }
    const name = nameOf(line.extId);
    return line.origin === "python" ? `${name} · Python` : name;
  };
  return (
    <div class="output-view panel-view">
      <Show when={store().error()}>
        {(message) => (
          <p class="panel-error" role="alert">
            {TEXT.loadError} {message()}
          </p>
        )}
      </Show>
      <Show when={store().lines().length > 0} fallback={null}>
        <div
          class="output-lines"
          role="log"
          aria-label={t("view.output.title")}
        >
          <For each={store().lines()}>
            {(line) => (
              <div
                class="output-line"
                data-level={line.level}
                data-origin={line.origin}
              >
                <span class="output-time">{formatTime(line.at_ms)}</span>
                <span class="output-level">{line.level}</span>
                <span class="output-origin">{originLabel(line)}</span>
                <span class="output-text">{line.text}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

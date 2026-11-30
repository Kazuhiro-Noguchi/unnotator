// ボトムパネル「出力」（contracts/ui-behavior.md の 5）。
// 拡張機能を選ぶ（ほかのログと混ぜない）・種別を選ぶ。行はテキストとして出す（`innerHTML` を使わない）。
import { For, Show } from "solid-js";
import type { ExtensionStore } from "../extensions/store";
import { useT } from "../solid";
import { extensionName } from "./names";
import type { OutputKind, OutputStore } from "./output";

export interface OutputViewProps {
  store: OutputStore;
  extensions: ExtensionStore;
}

export function OutputView(props: OutputViewProps) {
  const t = useT();
  const store = () => props.store;
  const options = () => {
    const rows = props.extensions.rows();
    const selected = store().extId();
    const known = rows.map((row) => ({ id: row.id, name: row.name }));
    if (selected !== null && !known.some((o) => o.id === selected)) {
      known.push({ id: selected, name: extensionName(rows, selected) });
    }
    return known;
  };
  const none = () => store().extId() === null;
  return (
    <div class="output-view panel-view">
      <div class="output-toolbar">
        <select
          class="output-ext"
          aria-label={t("output.extension")}
          value={store().extId() ?? ""}
          onChange={(e) => {
            const id = e.currentTarget.value;
            if (id !== "") void store().select(id);
          }}
        >
          <option value="" selected={none()}>
            {t("output.pick")}
          </option>
          <For each={options()}>
            {(option) => (
              <option
                value={option.id}
                selected={store().extId() === option.id}
              >
                {option.name}
              </option>
            )}
          </For>
        </select>
        <select
          class="output-kind"
          aria-label={t("output.kind")}
          value={store().kind()}
          onChange={(e) =>
            void store().setKind(e.currentTarget.value as OutputKind)
          }
        >
          <option value="extension" selected={store().kind() === "extension"}>
            {t("output.kind.extension")}
          </option>
          <option value="python" selected={store().kind() === "python"}>
            {t("output.kind.python")}
          </option>
        </select>
        <span class="panel-actions">
          <button
            type="button"
            class="button"
            disabled={none() || store().full()}
            onClick={() => void store().loadAll()}
          >
            {t("output.loadAll")}
          </button>
          <button
            type="button"
            class="button"
            disabled={none()}
            onClick={() => store().clear()}
          >
            {t("output.clear")}
          </button>
        </span>
      </div>
      <Show when={store().error()}>
        {(message) => (
          <p class="panel-error" role="alert">
            {t("output.loadError")} {message()}
          </p>
        )}
      </Show>
      <Show
        when={store().lines().length > 0}
        fallback={
          <p class="panel-empty">
            {none() ? t("output.pick") : t("output.empty")}
          </p>
        }
      >
        <div
          class="output-lines"
          role="log"
          aria-label={t("view.output.title")}
        >
          <For each={store().lines()}>
            {(line) => (
              <div class="output-line" data-level={line.level ?? undefined}>
                <Show when={line.level}>
                  {(level) => <span class="output-level">{level()}</span>}
                </Show>
                <span class="output-text">{line.text}</span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}

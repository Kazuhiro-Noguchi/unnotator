// 書き出し・取り込みの 2 列の骨組み: 左に形式の一覧（タイトルだけ）、右に選んだ形式の設定。
// 実行中の表示（RunView）は選択に関係なく、右の上部に出す。拡張機能の文字はテキストとしてだけ出す。
import { createMemo, createSignal, For, type JSX, Show } from "solid-js";
import { Icon } from "../../Icon";
import { useT } from "../../solid";
import type { PorterEntry } from "../../transfer/porters";
import RunView, { type RunViewProps } from "../RunView";

export interface TransferColumnsProps {
  /** 一覧の見出し。 */
  heading: string;
  entries: readonly PorterEntry[];
  selected: PorterEntry | undefined;
  /** 実行中は、行を押せなくする。 */
  disabled: boolean;
  onSelect(entry: PorterEntry): void;
  runner: RunViewProps["runner"];
  /** 2 列の外の下の帯（右端）。実行ボタンなど、常に見えていてほしいもの。 */
  footer?: JSX.Element;
  children: JSX.Element;
}

/** 形式の使えるものの最初（無ければ undefined）。 */
export function firstUsable(
  entries: readonly PorterEntry[],
): PorterEntry | undefined {
  return entries.find((entry) => entry.usable.ok);
}

/** 絞り込み: タイトル・拡張機能名・拡張機能 ID・拡張子のどれかに含まれる（大文字小文字は区別しない）。 */
function matches(entry: PorterEntry, needle: string): boolean {
  if (needle === "") return true;
  return [
    entry.title,
    entry.extName,
    entry.extId,
    ...entry.fileExtensions,
  ].some((text) => text.toLowerCase().includes(needle));
}

let suggestionSeq = 0;

/** 重複なし・空なし・昇順の候補。 */
function uniq(values: readonly string[]): string[] {
  return [...new Set(values.filter((v) => v !== ""))].sort((a, b) =>
    a.localeCompare(b),
  );
}

function Suggestions(props: { id: string; values: readonly string[] }) {
  return (
    <datalist id={props.id}>
      <For each={props.values}>{(value) => <option value={value} />}</For>
    </datalist>
  );
}

function includes(text: string, needle: string): boolean {
  return needle === "" || text.toLowerCase().includes(needle);
}

export default function TransferColumns(props: TransferColumnsProps) {
  const t = useT();
  const [filter, setFilter] = createSignal("");
  // 詳細検索: 項目ごとの欄。検索欄と、すべて併せて効く（AND）。
  const [advanced, setAdvanced] = createSignal(false);
  const [byTitle, setByTitle] = createSignal("");
  const [byExtension, setByExtension] = createSignal("");
  const [byFileExt, setByFileExt] = createSignal("");
  const suggestionId = `transfer-suggest-${++suggestionSeq}`;
  const titles = createMemo(() => uniq(props.entries.map((e) => e.title)));
  const extensions = createMemo(() =>
    uniq(props.entries.flatMap((e) => [e.extName, e.extId])),
  );
  const fileExts = createMemo(() =>
    uniq(props.entries.flatMap((e) => e.fileExtensions)),
  );
  const visible = createMemo(() => {
    const needle = filter().trim().toLowerCase();
    const title = byTitle().trim().toLowerCase();
    const extension = byExtension().trim().toLowerCase();
    const fileExt = byFileExt().trim().toLowerCase();
    return props.entries.filter(
      (entry) =>
        matches(entry, needle) &&
        includes(entry.title, title) &&
        (includes(entry.extName, extension) ||
          includes(entry.extId, extension)) &&
        (fileExt === "" ||
          entry.fileExtensions.some((e) => includes(e, fileExt))),
    );
  });
  return (
    <>
      <div class="transfer-columns">
        <div class="transfer-list">
          <h3>{props.heading}</h3>
          <div class="transfer-search">
            <input
              type="search"
              class="palette-input transfer-filter"
              placeholder={t("transfer.filter.placeholder")}
              aria-label={t("transfer.filter.placeholder")}
              list={`${suggestionId}-all`}
              value={filter()}
              onInput={(event) => setFilter(event.currentTarget.value)}
            />
            <Suggestions
              id={`${suggestionId}-all`}
              values={uniq([...titles(), ...extensions(), ...fileExts()])}
            />
            <button
              type="button"
              class="transfer-advanced-toggle"
              aria-label={t("transfer.filter.advanced")}
              title={t("transfer.filter.advanced")}
              aria-expanded={advanced() ? "true" : "false"}
              onClick={() => setAdvanced(!advanced())}
            >
              <Icon name="$(filter)" size={16} />
            </button>
          </div>
          <Show when={advanced()}>
            <div class="transfer-advanced">
              <label>
                <span>{t("transfer.filter.title")}</span>
                <input
                  type="search"
                  class="palette-input transfer-filter"
                  list={`${suggestionId}-title`}
                  value={byTitle()}
                  onInput={(event) => setByTitle(event.currentTarget.value)}
                />
              </label>
              <label>
                <span>{t("transfer.filter.extension")}</span>
                <input
                  type="search"
                  class="palette-input transfer-filter"
                  list={`${suggestionId}-ext`}
                  value={byExtension()}
                  onInput={(event) => setByExtension(event.currentTarget.value)}
                />
              </label>
              <label>
                <span>{t("transfer.filter.fileExt")}</span>
                <input
                  type="search"
                  class="palette-input transfer-filter"
                  list={`${suggestionId}-fileext`}
                  value={byFileExt()}
                  onInput={(event) => setByFileExt(event.currentTarget.value)}
                />
              </label>
              <Suggestions id={`${suggestionId}-title`} values={titles()} />
              <Suggestions id={`${suggestionId}-ext`} values={extensions()} />
              <Suggestions id={`${suggestionId}-fileext`} values={fileExts()} />
            </div>
          </Show>
          <ul class="transfer-rows" aria-label={props.heading}>
            <For each={visible()}>
              {(entry) => (
                <li class="transfer-row">
                  <button
                    type="button"
                    class="transfer-porter"
                    aria-current={
                      props.selected?.key === entry.key ? "true" : undefined
                    }
                    disabled={!entry.usable.ok || props.disabled}
                    onClick={() => props.onSelect(entry)}
                  >
                    {entry.title}
                  </button>
                </li>
              )}
            </For>
          </ul>
          <Show when={visible().length === 0}>
            <p class="transfer-filter-none">{t("transfer.filter.none")}</p>
          </Show>
        </div>
        <div class="transfer-settings">
          {/* 形式を選んでいなくても出す（閉じて開き直したダイアログでも、実行中の表示が見える） */}
          <RunView runner={props.runner} />
          <Show when={props.selected}>
            {(porter) => (
              <h3 class="transfer-settings-title">
                {porter().title}
                <span class="transfer-porter-ext">{porter().extName}</span>
              </h3>
            )}
          </Show>
          {props.children}
        </div>
      </div>
      <Show when={props.footer}>
        <div class="transfer-footer">{props.footer}</div>
      </Show>
    </>
  );
}

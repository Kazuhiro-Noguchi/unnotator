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

/** 重複なし・空なし・昇順の候補。 */
function uniq(values: readonly string[]): string[] {
  return [...new Set(values.filter((v) => v !== ""))].sort((a, b) =>
    a.localeCompare(b),
  );
}

export default function TransferColumns(props: TransferColumnsProps) {
  const t = useT();
  const [filter, setFilter] = createSignal("");
  const suggestions = createMemo(() =>
    uniq(
      props.entries.flatMap((e) => [
        e.title,
        e.extName,
        e.extId,
        ...e.fileExtensions,
      ]),
    ),
  );
  // 候補の一覧（自前。OS 標準の datalist はテーマの色・ホバーを付けられない）。
  const [suggestOpen, setSuggestOpen] = createSignal(false);
  const [activeIndex, setActiveIndex] = createSignal(-1);
  const candidates = createMemo(() => {
    const needle = filter().trim().toLowerCase();
    if (needle === "") return [];
    return suggestions()
      .filter(
        (v) => v.toLowerCase().includes(needle) && v.toLowerCase() !== needle,
      )
      .slice(0, 8);
  });
  const showSuggest = () => suggestOpen() && candidates().length > 0;
  const choose = (value: string) => {
    setFilter(value);
    setSuggestOpen(false);
    setActiveIndex(-1);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const count = candidates().length;
    if (event.key === "Escape" && showSuggest()) {
      event.stopPropagation();
      setSuggestOpen(false);
      setActiveIndex(-1);
    } else if (event.key === "ArrowDown" && count > 0) {
      event.preventDefault();
      setSuggestOpen(true);
      setActiveIndex((activeIndex() + 1) % count);
    } else if (event.key === "ArrowUp" && count > 0) {
      event.preventDefault();
      setSuggestOpen(true);
      setActiveIndex((activeIndex() - 1 + count) % count);
    } else if (event.key === "Enter" && showSuggest() && activeIndex() >= 0) {
      event.preventDefault();
      const value = candidates()[activeIndex()];
      if (value !== undefined) choose(value);
    }
  };
  const visible = createMemo(() => {
    const needle = filter().trim().toLowerCase();
    return props.entries.filter((entry) => matches(entry, needle));
  });
  return (
    <>
      <div class="transfer-columns">
        <div class="transfer-list">
          <h3>{props.heading}</h3>
          <div class="transfer-search">
            <span class="transfer-search-icon">
              <Icon name="$(search)" size={14} />
            </span>
            <input
              type="search"
              class="palette-input transfer-filter"
              placeholder={t("transfer.filter.placeholder")}
              aria-label={t("transfer.filter.placeholder")}
              autocomplete="off"
              value={filter()}
              onInput={(event) => {
                setFilter(event.currentTarget.value);
                setSuggestOpen(true);
                setActiveIndex(-1);
              }}
              onKeyDown={onKeyDown}
              onBlur={() => setSuggestOpen(false)}
            />
            <Show when={showSuggest()}>
              <div class="transfer-suggest" role="listbox">
                <For each={candidates()}>
                  {(value, index) => (
                    // biome-ignore lint/a11y/useKeyWithClickEvents: キーボードの操作は検索欄が受ける（矢印と Enter）
                    <div
                      class="transfer-suggest-option"
                      role="option"
                      tabIndex={-1}
                      aria-selected={activeIndex() === index()}
                      onPointerMove={() => setActiveIndex(index())}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => choose(value)}
                    >
                      {value}
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </div>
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

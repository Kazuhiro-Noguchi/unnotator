// 書き出し・取り込みの 2 列の骨組み: 左に形式の一覧（タイトルだけ）、右に選んだ形式の設定。
// 実行中の表示（RunView）は選択に関係なく、右の上部に出す。拡張機能の文字はテキストとしてだけ出す。
import { For, type JSX, Show } from "solid-js";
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

export default function TransferColumns(props: TransferColumnsProps) {
  return (
    <>
      <div class="transfer-columns">
        <div class="transfer-list">
          <h3>{props.heading}</h3>
          <div role="listbox" aria-label={props.heading}>
            <For each={props.entries}>
              {(entry) => (
                <button
                  type="button"
                  class="backstage-entry transfer-porter"
                  role="option"
                  aria-selected={props.selected?.key === entry.key}
                  disabled={!entry.usable.ok || props.disabled}
                  onClick={() => props.onSelect(entry)}
                >
                  {entry.title}
                </button>
              )}
            </For>
          </div>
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

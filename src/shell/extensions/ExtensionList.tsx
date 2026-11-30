// 拡張機能の一覧（011 T040）。検索（名前・ID・発行元。100 ms のデバウンス）・行の操作（有効 / 無効のスイッチ・[削除…]・詳細）。
// 拡張機能が提供する文字列は、ストアが `sanitizeText` を通した値だけを、Solid の通常の挿入（textContent）で出す。
// Python・`uv` に関する表示は、Python を使う拡張機能の操作（削除の確認）の中だけに置く。
import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
} from "solid-js";
import { format, type MessageKey } from "../../i18n";
import { useT } from "../solid";
import type { NotifyLevel } from "../types";
import { DeleteDialog, usesPython } from "./DeleteDialog";
import { DetailDialog } from "./DetailDialog";
import { ExtensionIcon } from "./ExtensionIcon";
import type { ExtensionsPort } from "./port";
import type { ExtensionSelection } from "./selection";
import type { ExtensionRow, ExtensionStatus } from "./store";

/** 検索の入力から絞り込みまでの待ち時間（ミリ秒）。 */
export const SEARCH_DEBOUNCE_MS = 100;

const STATUS_KEY: Record<ExtensionStatus, MessageKey> = {
  enabled: "extensions.status.enabled",
  disabled: "extensions.status.disabled",
  problem: "extensions.status.problem",
  missingDependency: "extensions.status.missingDependency",
  versionMismatch: "extensions.status.versionMismatch",
};

/** 有効にできない理由の文言（有効にできるものは無い）。 */
const REASON_KEY: Partial<Record<ExtensionStatus, MessageKey>> = {
  missingDependency: "extensions.reason.missingDependency",
  versionMismatch: "extensions.reason.versionMismatch",
  problem: "extensions.reason.problem",
};

export type Notify = (level: NotifyLevel, text: string) => void;

export interface ExtensionListProps {
  rows: Accessor<ExtensionRow[]>;
  /** 行の詳細（権限）・スイッチ・削除に使う。無ければ、操作は出さない。 */
  port?: ExtensionsPort | undefined;
  /** 制限モードのため、起動を止めたか。 */
  blocked: (id: string) => boolean;
  /** 操作のあとに、一覧を読み直す。 */
  onChanged?: (() => void) | undefined;
  notify?: Notify | undefined;
  debounceMs?: number;
  /** 外から選ぶ（問題の行からの移動）。選ばれた行は、詳細を開き、検索で隠れていれば絞り込みを外す。 */
  selection?: ExtensionSelection | undefined;
}

function matches(row: ExtensionRow, query: string): boolean {
  return (
    row.name.toLowerCase().includes(query) ||
    row.id.toLowerCase().includes(query) ||
    (row.publisher?.toLowerCase().includes(query) ?? false)
  );
}

function Row(props: {
  row: ExtensionRow;
  port?: ExtensionsPort | undefined;
  blocked: boolean;
  onDetail: (row: ExtensionRow) => void;
  selection?: ExtensionSelection | undefined;
}) {
  const t = useT();
  let element: HTMLLIElement | undefined;
  const selected = () => props.selection?.current()?.id === props.row.id;
  createEffect(
    on(
      () => props.selection?.current(),
      (current) => {
        if (current?.id !== props.row.id) return;
        element?.scrollIntoView?.({ block: "nearest" });
      },
    ),
  );
  const reasonKey = () => REASON_KEY[props.row.status];
  return (
    <li
      ref={element}
      class="extension-row"
      data-extension-id={props.row.id}
      aria-current={selected() ? "true" : undefined}
    >
      {/* 行をクリックすると、詳細のダイアログが開く（Enter・Space でも）。行の中身は、押せる 1 つのボタンにまとめる。 */}
      <button
        type="button"
        class="extension-row-button"
        onClick={() => {
          if (props.port) props.onDetail(props.row);
        }}
      >
        <ExtensionIcon extId={props.row.id} icon={props.row.icon} size={28} />
        <span class="extension-name">{props.row.name}</span>
        <span class="extension-status" data-status={props.row.status}>
          {t(STATUS_KEY[props.row.status])}
        </span>
        {/* 発行元は、必ず 1 行出す（書かれていないときは「発行元の記載なし」）。 */}
        <span
          class="extension-publisher"
          classList={{ "publisher-none": props.row.publisher === null }}
        >
          {props.row.publisher ?? t("extensions.list.publisherNone")}
        </span>
        <Show when={props.blocked}>
          <span class="extension-restricted">{t("trust.row.blocked")}</span>
        </Show>
        <Show when={reasonKey()}>
          {(key) => (
            <span class="extension-reason">
              {t(key())}
              <For each={props.row.problems}>
                {(problem) => <span> {problem.message}</span>}
              </For>
            </span>
          )}
        </Show>
      </button>
    </li>
  );
}

export function ExtensionList(props: ExtensionListProps) {
  const t = useT();
  const [query, setQuery] = createSignal("");
  const [applied, setApplied] = createSignal("");
  const [busy, setBusy] = createSignal<ReadonlySet<string>>(new Set());
  const [pendingDelete, setPendingDelete] = createSignal<ExtensionRow | null>(
    null,
  );
  const [detailId, setDetailId] = createSignal<string | null>(null);
  const detailRow = () => {
    const id = detailId();
    return id === null ? undefined : props.rows().find((r) => r.id === id);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    if (timer !== undefined) clearTimeout(timer);
  });

  function onSearch(value: string): void {
    setQuery(value);
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      setApplied(value);
    }, props.debounceMs ?? SEARCH_DEBOUNCE_MS);
  }

  const visible = createMemo(() => {
    const needle = applied().trim().toLowerCase();
    const rows = props.rows();
    return needle === "" ? rows : rows.filter((row) => matches(row, needle));
  });

  // 外から選ばれたら、絞り込みを外す（選んだ行が隠れないように）。
  createEffect(
    on(
      () => props.selection?.current(),
      (current) => {
        if (!current) return;
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        setQuery("");
        setApplied("");
        setDetailId(current.id);
      },
    ),
  );

  function markBusy(id: string, on: boolean): void {
    setBusy((current) => {
      const next = new Set(current);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });
  }

  async function toggle(row: ExtensionRow): Promise<void> {
    const port = props.port;
    if (!port || busy().has(row.id)) return;
    const enable = row.status !== "enabled";
    markBusy(row.id, true);
    try {
      const { envRemoved } = await port.setEnabled(row.id, enable);
      if (!enable && usesPython(row) && !envRemoved) {
        props.notify?.("warn", t("extensions.list.envNotRemoved"));
      }
    } catch {
      props.notify?.("error", t("extensions.list.toggleFailed"));
    } finally {
      markBusy(row.id, false);
      props.onChanged?.();
    }
  }

  async function remove(row: ExtensionRow, removeEnv: boolean): Promise<void> {
    const port = props.port;
    setPendingDelete(null);
    if (!port) return;
    try {
      await port.remove(row.id, row.version, removeEnv);
    } catch {
      props.notify?.("error", t("extensions.list.removeFailed"));
    } finally {
      props.onChanged?.();
    }
  }

  return (
    <>
      <div class="extensions-search">
        <input
          type="search"
          class="extension-search"
          aria-label={t("extensions.search.label")}
          placeholder={t("extensions.search.placeholder")}
          value={query()}
          onInput={(event) => onSearch(event.currentTarget.value)}
        />
      </div>
      <Show when={visible().length === 0}>
        <p class="extensions-no-match">{t("extensions.search.none")}</p>
      </Show>
      <ul class="extensions-list" aria-label={t("extensions.list")}>
        <For each={visible()}>
          {(row) => (
            <Row
              row={row}
              port={props.port}
              blocked={props.blocked(row.id)}
              onDetail={(r) => setDetailId(r.id)}
              selection={props.selection}
            />
          )}
        </For>
      </ul>
      <Show when={props.port ? detailRow() : undefined}>
        {(row) => (
          <DetailDialog
            row={row()}
            port={props.port as ExtensionsPort}
            onClose={() => setDetailId(null)}
            busy={busy().has(row().id)}
            canToggle={REASON_KEY[row().status] === undefined}
            onToggle={(r) => void toggle(r)}
            onDelete={(r) => {
              setDetailId(null);
              setPendingDelete(r);
            }}
          />
        )}
      </Show>
      <Show when={pendingDelete()}>
        {(row) => (
          <DeleteDialog
            row={row()}
            onConfirm={(removeEnv) => void remove(row(), removeEnv)}
            onCancel={() => setPendingDelete(null)}
          />
        )}
      </Show>
    </>
  );
}

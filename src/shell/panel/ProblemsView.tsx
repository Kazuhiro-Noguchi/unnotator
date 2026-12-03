// ボトムパネル「問題」（contracts/ui-behavior.md の 5）。出どころは Python・登録簿・シェル。
// 拡張機能ごとにまとめて折りたたむ。内部の理由のコードは、行の詳細にだけ小さく出す。
import { createSignal, For, Show } from "solid-js";
import { format, type MessageKey } from "../../i18n";
import type { ExtensionsPort } from "../extensions/port";
import type { ExtensionStore } from "../extensions/store";
import { useT } from "../solid";
import { type AsyncAction, errorText, extensionName } from "./names";
import type { ProblemAction } from "./problem-text";
import type { ProblemGroup, ProblemItem, ProblemStore } from "./problems";

export interface ProblemsViewProps {
  store: ProblemStore;
  extensions: ExtensionStore;
  port: ExtensionsPort;
  /** [出力を開く]。渡されなければ、そのボタンは出さない。 */
  onOpenOutput?: ((extId: string) => void) | undefined;
  /** [拡張機能を開く]（サイドバーの該当の拡張機能へ）。渡されなければ、そのボタンは出さない。 */
  onOpenExtension?: ((extId: string) => void) | undefined;
  /** [信頼を選ぶ]。渡されなければ、そのボタンは出さない。 */
  onChooseTrust?: (() => void) | undefined;
}

const ACTION_KEY: Record<ProblemAction, MessageKey> = {
  retry: "problems.action.retry",
  stop: "problems.action.stop",
  openOutput: "problems.action.openOutput",
  chooseTrust: "problems.action.chooseTrust",
  openExtension: "problems.action.openExtension",
};

function ProblemItemRow(props: ProblemsViewProps & { item: ProblemItem }) {
  const t = useT();
  const [error, setError] = createSignal<string | null>(null);
  const handler = (action: ProblemAction): (() => void) | undefined => {
    const extId = props.item.extId;
    const run = (call: AsyncAction) => () => {
      setError(null);
      call().catch((e: unknown) => setError(errorText(e)));
    };
    switch (action) {
      case "retry":
        return run(() => props.port.pythonRetry(extId));
      case "stop":
        return run(() => props.port.pythonStop(extId));
      case "openOutput": {
        const open = props.onOpenOutput;
        return open ? () => open(extId) : undefined;
      }
      case "chooseTrust":
        return props.onChooseTrust;
      case "openExtension": {
        const open = props.onOpenExtension;
        return open ? () => open(extId) : undefined;
      }
    }
  };
  const actions = () =>
    props.item.actions.flatMap((action) => {
      const run = handler(action);
      return run ? [{ action, run }] : [];
    });
  return (
    <li class="problem-row" data-source={props.item.source}>
      <span class="problem-title">{t(props.item.titleKey)}</span>
      <p class="problem-body">{t(props.item.bodyKey)}</p>
      <span class="panel-actions">
        <For each={actions()}>
          {(entry) => (
            <button type="button" class="button" onClick={entry.run}>
              {t(ACTION_KEY[entry.action])}
            </button>
          )}
        </For>
      </span>
      <Show when={error()}>
        {(message) => (
          <span class="panel-error" role="alert">
            {message()}
          </span>
        )}
      </Show>
      <details class="problem-detail">
        <summary>{t("problems.detail")}</summary>
        <small class="problem-code">
          {t("problems.detailCode")}: {props.item.code}
        </small>
        <Show when={props.item.detail}>
          {(detail) => <pre class="problem-detail-text">{detail()}</pre>}
        </Show>
      </details>
    </li>
  );
}

function Group(props: ProblemsViewProps & { group: ProblemGroup }) {
  const t = useT();
  const [open, setOpen] = createSignal(true);
  const name = () => extensionName(props.extensions.rows(), props.group.extId);
  return (
    <li class="problem-group" data-ext-id={props.group.extId}>
      <button
        type="button"
        class="problem-group-toggle"
        aria-expanded={open()}
        aria-label={format(t("problems.groupToggle"), { name: name() })}
        onClick={() => setOpen(!open())}
      >
        <span class="problem-group-name">{name()}</span>
        <span class="problem-group-count">
          {format(t("problems.count"), { count: props.group.items.length })}
        </span>
      </button>
      <Show when={open()}>
        <ul class="panel-list">
          <For each={props.group.items}>
            {(item) => <ProblemItemRow {...props} item={item} />}
          </For>
        </ul>
      </Show>
    </li>
  );
}

export function ProblemsView(props: ProblemsViewProps) {
  const t = useT();
  return (
    <div class="problems-view panel-view">
      <Show
        when={props.store.groups().length > 0}
        fallback={<p class="panel-empty">{t("problems.none")}</p>}
      >
        <ul class="panel-list" aria-label={t("problems.list")}>
          <For each={props.store.groups()}>
            {(group) => <Group {...props} group={group} />}
          </For>
        </ul>
      </Show>
    </div>
  );
}

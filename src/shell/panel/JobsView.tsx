// ボトムパネル「ジョブ」（contracts/ui-behavior.md の 5）。
// 上: Python のワーカーの状態（拡張機能ごと）。下: ジョブの行。
// 拡張機能が提供する文字列は、ストアが浄化したものを、Solid の通常の挿入（textContent）で出す。
import { createSignal, For, Show } from "solid-js";
import type { MessageKey } from "../../i18n";
import type { ExtensionsPort } from "../extensions/port";
import type { ExtensionStore } from "../extensions/store";
import { fromStore, useT } from "../solid";
import type { JobRow, JobStore, WorkerDisplay, WorkerRow } from "./jobs";
import { type AsyncAction, errorText, extensionName } from "./names";
import { describePythonProblem } from "./problem-text";

export interface JobsViewProps {
  store: JobStore;
  extensions: ExtensionStore;
  port: ExtensionsPort;
}

const WORKER_KEY: Record<WorkerDisplay, MessageKey> = {
  syncing: "jobs.worker.syncing",
  starting: "jobs.worker.starting",
  idle: "jobs.worker.idle",
  busy: "jobs.worker.busy",
  crashed: "jobs.worker.crashed",
  envFailed: "jobs.worker.envFailed",
  disabled: "jobs.worker.disabled",
};

const PHASE_KEY = {
  Started: "jobs.phase.Started",
  Finished: "jobs.phase.Finished",
  Failed: "jobs.phase.Failed",
  Cancelled: "jobs.phase.Cancelled",
} as const satisfies Record<JobRow["phase"], MessageKey>;

const RETRY_STATES: readonly WorkerDisplay[] = [
  "crashed",
  "envFailed",
  "disabled",
];
/**
 * 環境の構築中も、[停止] で止められる（010 の `on_stop` が構築の取り消しを送り、`EnvSyncCancelled` になる）。
 * `EnvFailed`・`Disabled` への停止は、010 では何も起きないので出さない。
 */
const STOP_STATES: readonly WorkerDisplay[] = ["crashed", "syncing"];

function useAction() {
  const [error, setError] = createSignal<string | null>(null);
  const run = (action: AsyncAction) => {
    setError(null);
    action().catch((e: unknown) => setError(errorText(e)));
  };
  return { error, run };
}

function WorkerItem(props: {
  worker: WorkerRow;
  name: string;
  port: ExtensionsPort;
}) {
  const t = useT();
  const { error, run } = useAction();
  return (
    <li
      class="worker-row"
      data-ext-id={props.worker.extId}
      data-display={props.worker.display}
    >
      <span class="worker-ext">{props.name}</span>
      <span class="worker-state" data-display={props.worker.display}>
        {t(WORKER_KEY[props.worker.display])}
      </span>
      <Show when={props.worker.display === "syncing"}>
        <progress
          class="worker-progress"
          data-indeterminate="true"
          aria-label={t("jobs.progress")}
        />
      </Show>
      <Show when={props.worker.reasonCode}>
        {(code) => (
          <span class="worker-reason">
            {t(describePythonProblem(code()).titleKey)}
          </span>
        )}
      </Show>
      <span class="panel-actions">
        <Show when={RETRY_STATES.includes(props.worker.display)}>
          <button
            type="button"
            class="button"
            onClick={() =>
              run(() => props.port.pythonRetry(props.worker.extId))
            }
          >
            {t("jobs.retry")}
          </button>
        </Show>
        <Show when={STOP_STATES.includes(props.worker.display)}>
          <button
            type="button"
            class="button"
            onClick={() => run(() => props.port.pythonStop(props.worker.extId))}
          >
            {t("jobs.stop")}
          </button>
        </Show>
      </span>
      <Show when={error()}>
        {(message) => (
          <span class="panel-error" role="alert">
            {message()}
          </span>
        )}
      </Show>
    </li>
  );
}

function JobItem(props: {
  job: JobRow;
  name: string;
  port: ExtensionsPort;
  store: JobStore;
}) {
  const t = useT();
  const { error, run } = useAction();
  const active = () => props.job.phase === "Started";
  const transfer = () => props.job.kind === "transfer";
  /** 書き出し・取り込みの終わりの文（打ち切りは、理由を添える）。 */
  const phaseText = () =>
    props.job.aborted
      ? t("transfer.report.aborted")
      : t(PHASE_KEY[props.job.phase]);
  return (
    <li
      class="job-row"
      data-ext-id={props.job.extId}
      data-request-key={props.job.requestKey}
      data-phase={props.job.phase}
      data-kind={props.job.kind}
    >
      <span class="job-ext">{props.name}</span>
      <span class="job-method">{props.job.method}</span>
      <Show
        when={active()}
        fallback={<span class="job-phase">{phaseText()}</span>}
      >
        <Show
          when={props.job.fraction !== null}
          fallback={
            <progress
              class="job-progress"
              data-indeterminate="true"
              aria-label={t("jobs.progress")}
            />
          }
        >
          <progress
            class="job-progress"
            value={props.job.fraction ?? 0}
            max="1"
            aria-label={t("jobs.progress")}
          />
        </Show>
      </Show>
      <Show when={props.job.message}>
        {(message) => <span class="job-message">{message()}</span>}
      </Show>
      <Show when={props.job.editBlocked}>
        <span class="job-blocked">{t("transfer.status.editBlocked")}</span>
      </Show>
      <span class="panel-actions">
        <Show when={active()}>
          <button
            type="button"
            class="button job-cancel"
            disabled={props.job.cancelling}
            onClick={() =>
              run(() =>
                transfer()
                  ? props.store.cancelTransfer()
                  : props.port.cancelJob(props.job.extId, props.job.requestKey),
              )
            }
          >
            {props.job.cancelling ? t("transfer.cancelling") : t("jobs.cancel")}
          </button>
        </Show>
      </span>
      <Show when={error()}>
        {(message) => (
          <span class="panel-error" role="alert">
            {message()}
          </span>
        )}
      </Show>
    </li>
  );
}

export function JobsView(props: JobsViewProps) {
  const t = useT();
  const workers = fromStore(props.store.workers, props.store.subscribe);
  const jobs = fromStore(props.store.jobs, props.store.subscribe);
  return (
    <div class="jobs-view panel-view">
      <section class="panel-section">
        <h3 class="panel-heading">{t("jobs.workers")}</h3>
        <Show
          when={workers().length > 0}
          fallback={<p class="panel-empty">{t("jobs.noWorkers")}</p>}
        >
          <ul class="panel-list">
            <For each={workers()}>
              {(worker) => (
                <WorkerItem
                  worker={worker}
                  name={extensionName(props.extensions.rows(), worker.extId)}
                  port={props.port}
                />
              )}
            </For>
          </ul>
        </Show>
      </section>
      <section class="panel-section">
        <h3 class="panel-heading">{t("jobs.list")}</h3>
        <Show
          when={jobs().length > 0}
          fallback={<p class="panel-empty">{t("jobs.noJobs")}</p>}
        >
          <ul class="panel-list">
            <For each={jobs()}>
              {(job) => (
                <JobItem
                  job={job}
                  name={extensionName(props.extensions.rows(), job.extId)}
                  port={props.port}
                  store={props.store}
                />
              )}
            </For>
          </ul>
        </Show>
      </section>
    </div>
  );
}

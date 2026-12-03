// ジョブの一覧とワーカーの状態のストア（011 の research.md R10、data-model.md の `JobRow`・`WorkerRow`）。
// `PythonJobEvent` で行を作り、`PythonProgressEvent` を 100 ms にまとめて反映する。
// 画面は `fromStore`（src/shell/solid.ts）で読む。`src/ipc` からは型だけを読む。
import type {
  JobPhaseDto,
  PythonJobEvent,
  PythonProgressEvent,
  PythonStateEvent,
  WorkerStateDto,
  WorkerStatusDto,
} from "../../ipc/bindings";
import type { ExtensionsPort } from "../extensions/port";
import { sanitizeText } from "../sanitize-text";
import type { StatusStore } from "../status/store";
import type { TransferRun, TransferRunner } from "../transfer/runner";

/** 進捗の反映をまとめる待ち時間（ミリ秒）。 */
export const PROGRESS_MS = 100;
/** 残す完了済みジョブの件数（data-model.md の「件数の上限」）。 */
export const MAX_FINISHED_JOBS = 50;
const METHOD_MAX = 200;
const MESSAGE_MAX = 400;

/** ジョブの行の種類。`python` は Python の要求、`transfer` は書き出し・取り込み（012）。 */
export type JobKind = "python" | "transfer";

export type JobRow = {
  kind: JobKind;
  /** キャンセルを送った（打ち切りか停止を待っている）。`transfer` のみ。 */
  cancelling: boolean;
  /** 応じないため打ち切った。`transfer` のみ（`phase` は `Failed`）。 */
  aborted: boolean;
  /** 取り込み中で、編集できない（理由を行に出す）。`transfer` のみ。 */
  editBlocked: boolean;
  /** 内部の ID（port の呼び出しに使う。表示は浄化してから）。 */
  extId: string;
  requestKey: string;
  /** 内容（要求のメソッド名）。`sanitizeText` 済み。 */
  method: string;
  phase: JobPhaseDto;
  /** 0〜1。割合が無いとき（不定）は null。 */
  fraction: number | null;
  /** `sanitizeText` 済み。 */
  message: string | null;
  startedAt: number;
};

/** ワーカーの状態の表示の種類（7 種）。 */
export type WorkerDisplay =
  | "syncing"
  | "starting"
  | "idle"
  | "busy"
  | "crashed"
  | "envFailed"
  | "disabled";

/**
 * 状態 10 種を、表示の 7 種にする。まだ起動していない・止めている途中のもの
 * （`EnvMissing`・`Stopped`・`Stopping`）は、呼ばれるまで動かない待機中にまとめる。
 */
export function workerDisplay(state: WorkerStateDto): WorkerDisplay {
  switch (state) {
    case "Syncing":
      return "syncing";
    case "Starting":
      return "starting";
    case "Busy":
      return "busy";
    case "Crashed":
      return "crashed";
    case "EnvFailed":
      return "envFailed";
    case "Disabled":
      return "disabled";
    default:
      return "idle";
  }
}

export type WorkerRow = {
  extId: string;
  state: WorkerStateDto;
  display: WorkerDisplay;
  /** 失敗の理由のコード（無ければ null）。 */
  reasonCode: string | null;
  /** 理由の詳細（JSON のテキスト）。 */
  reasonDetail: string | null;
  inFlight: number;
};

export type JobStore = {
  /** 実行中と完了（古い順）。 */
  jobs(): JobRow[];
  /** 拡張機能 ID の順。 */
  workers(): WorkerRow[];
  /** 実行中のジョブの件数。 */
  activeCount(): number;
  /** 実行中の書き出し・取り込みをキャンセルする。 */
  cancelTransfer(): Promise<void>;
  /** `python_state` の読み込みの失敗（無ければ null）。 */
  error(): string | null;
  /** `python_state` から、ワーカーの状態を読み直す。 */
  refresh(): Promise<void>;
  /** プロジェクトを閉じたとき。ジョブを空にする（ワーカーの状態はアプリ全体なので残す）。 */
  reset(): void;
  subscribe(listener: () => void): () => void;
  dispose(): void;
};

/** 書き出し・取り込みの実行（`TransferRunner` の、使う部分）。 */
export type TransferJobSource = Pick<
  TransferRunner,
  "current" | "subscribe" | "cancel"
>;

export type JobStoreOptions = {
  port: ExtensionsPort;
  /** 渡すと、実行を `kind: "transfer"` の行にする。 */
  transfer?: TransferJobSource;
  now?: () => number;
  progressMs?: number;
  maxFinished?: number;
};

const keyOf = (extId: string, requestKey: string) =>
  `${extId}\u0000${requestKey}`;

function toWorker(status: WorkerStatusDto): WorkerRow {
  return {
    extId: status.ext_id,
    state: status.state,
    display: workerDisplay(status.state),
    reasonCode: status.reason?.code ?? null,
    reasonDetail: status.reason?.detail_json ?? null,
    inFlight: status.in_flight,
  };
}

export function createJobStore(options: JobStoreOptions): JobStore {
  const { port } = options;
  const now = options.now ?? Date.now;
  const progressMs = options.progressMs ?? PROGRESS_MS;
  const maxFinished = options.maxFinished ?? MAX_FINISHED_JOBS;

  let pythonJobs: JobRow[] = [];
  let transferJobs: JobRow[] = [];
  /** 画面に出す行（Python と書き出し・取り込みを、始まった順に）。 */
  let jobs: JobRow[] = [];
  const merge = () => {
    jobs = [...pythonJobs, ...transferJobs];
  };
  let workers = new Map<string, WorkerRow>();
  let error: string | null = null;
  let disposed = false;
  const pending = new Map<string, PythonProgressEvent>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };

  function onJob(event: PythonJobEvent): void {
    const key = keyOf(event.ext_id, event.request_key);
    if (event.phase === "Started") {
      pythonJobs = [
        ...pythonJobs.filter((j) => keyOf(j.extId, j.requestKey) !== key),
        {
          extId: event.ext_id,
          requestKey: event.request_key,
          method: sanitizeText(event.method, METHOD_MAX),
          phase: "Started",
          fraction: null,
          message: null,
          startedAt: now(),
          kind: "python",
          cancelling: false,
          aborted: false,
          editBlocked: false,
        },
      ];
      merge();
      emit();
      return;
    }
    pending.delete(key);
    const index = pythonJobs.findIndex(
      (j) => keyOf(j.extId, j.requestKey) === key && j.phase === "Started",
    );
    if (index < 0) return;
    pythonJobs = pythonJobs.map((job, i) =>
      i === index ? { ...job, phase: event.phase } : job,
    );
    let surplus =
      pythonJobs.filter((j) => j.phase !== "Started").length - maxFinished;
    if (surplus > 0) {
      pythonJobs = pythonJobs.filter(
        (j) => j.phase === "Started" || surplus-- <= 0,
      );
    }
    merge();
    emit();
  }

  function flushProgress(): void {
    timer = undefined;
    const events = [...pending.values()];
    pending.clear();
    let changed = false;
    for (const event of events) {
      const key = keyOf(event.ext_id, event.request_key);
      pythonJobs = pythonJobs.map((job) => {
        if (keyOf(job.extId, job.requestKey) !== key || job.phase !== "Started")
          return job;
        changed = true;
        return {
          ...job,
          fraction:
            event.fraction === null ||
            event.fraction === undefined ||
            !Number.isFinite(event.fraction)
              ? null
              : Math.min(1, Math.max(0, event.fraction)),
          message:
            event.message === null || event.message === undefined
              ? null
              : sanitizeText(event.message, MESSAGE_MAX),
        };
      });
    }
    if (changed) {
      merge();
      emit();
    }
  }

  function onProgress(event: PythonProgressEvent): void {
    const key = keyOf(event.ext_id, event.request_key);
    const known = pythonJobs.some(
      (j) => keyOf(j.extId, j.requestKey) === key && j.phase === "Started",
    );
    if (!known) return;
    pending.set(key, event);
    if (timer === undefined) timer = setTimeout(flushProgress, progressMs);
  }

  function onState(event: PythonStateEvent): void {
    const next = new Map(workers);
    next.set(event.ext_id, toWorker(event));
    workers = next;
    emit();
  }

  const PHASE_OF = {
    done: "Finished",
    failed: "Failed",
    aborted: "Failed",
    cancelled: "Cancelled",
  } as const;

  /** 実行の状態を、`kind: "transfer"` の行にする（進捗のまとめは、実行側で済んでいる）。 */
  function onTransfer(): void {
    const run = options.transfer?.current();
    if (run === null || run === undefined) return;
    const row = toTransferRow(run);
    const exists = transferJobs.some((j) => j.requestKey === run.id);
    transferJobs = exists
      ? transferJobs.map((j) => (j.requestKey === run.id ? row : j))
      : [...transferJobs, row];
    let surplus =
      transferJobs.filter((j) => j.phase !== "Started").length - maxFinished;
    if (surplus > 0) {
      transferJobs = transferJobs.filter(
        (j) => j.phase === "Started" || surplus-- <= 0,
      );
    }
    merge();
    emit();
  }

  function toTransferRow(run: TransferRun): JobRow {
    const active =
      run.phase === "preparing" ||
      run.phase === "running" ||
      run.phase === "finalizing" ||
      run.phase === "cancelling";
    return {
      kind: "transfer",
      extId: run.request.porter.extId,
      requestKey: run.id,
      method: sanitizeText(run.request.porter.title, METHOD_MAX),
      phase: active ? "Started" : PHASE_OF[run.phase as keyof typeof PHASE_OF],
      fraction: run.fraction,
      message:
        run.message === undefined
          ? null
          : sanitizeText(run.message, MESSAGE_MAX),
      startedAt: run.startedAt,
      cancelling: run.phase === "cancelling",
      aborted: run.phase === "aborted",
      editBlocked: active && run.kind === "import",
    };
  }

  const offs = [
    ...(options.transfer ? [options.transfer.subscribe(onTransfer)] : []),
    port.onPythonJob(onJob),
    port.onPythonProgress(onProgress),
    port.onPythonState(onState),
  ];

  return {
    jobs: () => jobs,
    workers: () => [...workers.values()].sort((a, b) => cmp(a.extId, b.extId)),
    activeCount: () => jobs.filter((j) => j.phase === "Started").length,
    cancelTransfer: async () => {
      await options.transfer?.cancel();
    },
    error: () => error,
    async refresh() {
      try {
        const statuses = await port.pythonState();
        if (disposed) return;
        workers = new Map(statuses.map((s) => [s.ext_id, toWorker(s)]));
        error = null;
      } catch (e) {
        if (disposed) return;
        error = e instanceof Error ? e.message : String(e);
      }
      emit();
    },
    reset() {
      pending.clear();
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      pythonJobs = [];
      transferJobs = transferJobs.filter((j) => j.phase === "Started");
      merge();
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      pending.clear();
      for (const off of offs) off();
      listeners.clear();
    },
  };
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const PROGRESS_SCALE = 1000;

/**
 * ステータスバーに結ぶ。`status.jobs` は実行中の件数、進捗は割合のあるジョブの平均。
 * 自分が出した進捗だけを消す（走査などほかの進捗には触らない）。
 */
export function bindJobStatus(
  store: JobStore,
  status: StatusStore,
): () => void {
  let owned = false;
  const apply = () => {
    status.setJobs(store.activeCount());
    const fractions = store
      .jobs()
      .filter(
        (j) =>
          j.kind === "python" && j.phase === "Started" && j.fraction !== null,
      )
      .map((j) => j.fraction as number);
    if (fractions.length > 0) {
      const average = fractions.reduce((a, b) => a + b, 0) / fractions.length;
      status.setProgress({
        done: Math.round(average * PROGRESS_SCALE),
        total: PROGRESS_SCALE,
      });
      owned = true;
    } else if (owned) {
      status.setProgress(null);
      owned = false;
    }
  };
  apply();
  return store.subscribe(apply);
}

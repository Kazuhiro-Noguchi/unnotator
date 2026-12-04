// 書き出し・取り込みの実行（`TransferRunner`。specs/012-import-export/data-model.md の TransferRun・RunReport）。
// 同時に 1 つ（FR-023）。書き出しの経路: 対象の解決 → `export_open` → 枠で `export` → `export_finish`。
// 失敗・例外・中断では `export_abort` で一時の場所を捨てる（DB・出力先は変わらない）。
// 取り込みの経路: `import_stage_begin` → `import_open` → 枠で `import` → `import_stage_commit`。
// 確定まで DB に触れない。失敗・キャンセル・例外・拡張機能の停止では、必ず `finally` で `import_stage_abort`（FR-030）。
// ホスト（`src/host`）は構造で受ける（シェルがホストを import しない）。
import { sanitizeText } from "../sanitize-text";
import {
  consoleTransferLog,
  type TransferDebugLog,
  type TransferLogFields,
} from "./debug-log";
import {
  type AssetAddDone,
  parseTransferFailure,
  type TransferPort,
  type TransferScope,
} from "./port";

const REASON_MAX = 200;
const MESSAGE_MAX = 200;
const FAILURE_MAX = 500;
/** 画面へ進捗を反映するまとめの間隔（ミリ秒）。ジョブの `PROGRESS_MS` と同じ。 */
export const PROGRESS_MS = 100;
/** キャンセルを送って、応じない実装を打ち切るまでの時間（ミリ秒）。 */
export const ABORT_TIMEOUT_MS = 10_000;

export type TransferRunPhase =
  | "preparing"
  | "running"
  | "finalizing"
  | "done"
  | "failed"
  | "cancelling"
  | "cancelled"
  | "aborted";

const ACTIVE: ReadonlySet<TransferRunPhase> = new Set([
  "preparing",
  "running",
  "finalizing",
  "cancelling",
]);

export type RunOutcome = "done" | "failed" | "cancelled" | "aborted";

export interface RunSkipped {
  reason: string;
  count: number;
}

export interface RunFailure {
  /** 理由コード（`exists`・`size_limit`・`path_rejected:…`・`empty_scope`・`extension_failed` など）。 */
  code: string;
  /** 表示用の文（`sanitizeText` 済み）。 */
  message: string;
}

export interface RunReport {
  outcome: RunOutcome;
  /** 書き出した件数 / 作成した件数。 */
  count: number;
  skipped: RunSkipped[];
  failure?: RunFailure;
  /** 拡張機能がアセットを追加したときの、追加の件数（登録できたときだけ）。 */
  assets?: AssetAddDone;
}

export interface ExportRunRequest {
  porter: {
    /** `<拡張機能 ID>/<porter の id>`。 */
    key: string;
    extId: string;
    title: string;
    output: "file" | "folder";
  };
  scope: TransferScope;
  location: string;
  options: Record<string, unknown>;
  overwriteConfirmed: boolean;
}

export interface ImportRunRequest {
  porter: {
    /** `<拡張機能 ID>/<porter の id>`。 */
    key: string;
    extId: string;
    title: string;
    /** 入力元の形（ファイル / フォルダ）。 */
    input: "file" | "folder";
    /** 省略 = アノテーション。`assets` ならアセットの追加（作業場は使わない）。 */
    target?: "annotations" | "assets";
  };
  /** `target: "assets"` のとき必須。追加先（プロジェクトのフォルダからの相対。空ならフォルダ直下）と、同名の扱い。 */
  assets?: { dest: string; conflict: "rename" | "skip" };
  /** 入力元のファイル / フォルダ。 */
  location: string;
  options: Record<string, unknown>;
}

export interface TransferRun {
  id: string;
  kind: "export" | "import";
  /** `PorterEntry.key`。 */
  porter: string;
  request: ExportRunRequest | ImportRunRequest;
  phase: TransferRunPhase;
  /** 0〜1。分からなければ `null`（不定）。 */
  fraction: number | null;
  message: string | undefined;
  startedAt: number;
  finishedAt?: number;
  report?: RunReport;
}

/** 枠の中の実装を呼ぶ入口（`TransferHost` の、使う部分）。 */
export interface TransferRunHost {
  /** 応じない拡張機能を打ち切る: その拡張機能の裏の枠を作り直す（走っている実行は、ここで終わる）。 */
  terminate?(extId: string): Promise<void> | void;
  runExport(request: {
    extId: string;
    localId: string;
    session: string;
    assetIds: string[];
    labelIds: string[] | null;
    destination: string;
    options: Record<string, unknown>;
    signal: AbortSignal;
    onProgress: (fraction: number | null, message: string | undefined) => void;
  }): Promise<{ written: number; skipped: RunSkipped[] }>;
  runImport(request: {
    extId: string;
    localId: string;
    session: string;
    /** 取り込みの作業場（`import_stage_begin`）。実行中の書き込みは、ここへ溜まる。 */
    stage?: string;
    source: string;
    options: Record<string, unknown>;
    signal: AbortSignal;
    onProgress: (fraction: number | null, message: string | undefined) => void;
  }): Promise<{ created: number; skipped: RunSkipped[] }>;
}

export interface TransferRunnerDeps {
  port: TransferPort;
  host: TransferRunHost;
  now?: () => number;
  /** 進捗のまとめの間隔（既定 100 ms。0 以下ならまとめない）。 */
  progressMs?: number;
  /** キャンセルから打ち切りまでの時間（既定 10 秒）。 */
  abortTimeoutMs?: number;
  /** debug ログ（既定は開発時だけ `console.debug`）。中身・パスは渡さない。 */
  log?: TransferDebugLog;
}

export class TransferBusyError extends Error {
  readonly code = "busy";
  constructor() {
    super("a transfer is already running (実行中のジョブがあります)");
    this.name = "TransferBusyError";
  }
}

export interface TransferRunner {
  /** いまの実行（終わったものも、次の実行まで残す）。無ければ `null`。 */
  current(): TransferRun | null;
  /** 実行中（Preparing〜Finalizing・Cancelling）か。 */
  isActive(): boolean;
  subscribe(listener: () => void): () => void;
  /** 書き出しを実行する。すでに実行中なら `busy`（`TransferBusyError`）で拒否する。失敗は投げず、`RunReport` で返す。 */
  startExport(request: ExportRunRequest): Promise<RunReport>;
  /**
   * 取り込みを実行する。同時に 1 つ（`busy`）。全部成功か、何も変えないかのどちらか。
   * 失敗は投げず、`RunReport` で返す。
   */
  startImport(request: ImportRunRequest): Promise<RunReport>;
  /** 実行中の取り込み・書き出しを中止する。止まって後始末が終わってから戻る。実行中でなければ何もしない。 */
  cancel(): Promise<void>;
}

function mergeSkipped(list: readonly RunSkipped[]): RunSkipped[] {
  const byReason = new Map<string, number>();
  for (const item of list) {
    const reason = sanitizeText(item.reason, REASON_MAX);
    byReason.set(reason, (byReason.get(reason) ?? 0) + item.count);
  }
  return [...byReason].map(([reason, count]) => ({ reason, count }));
}

function failureOf(error: unknown, fallbackCode: string): RunFailure {
  // IPC の失敗: `message` に JSON `{ message, reason }`
  const raw =
    typeof error === "object" && error !== null && "message" in error
      ? String((error as { message: unknown }).message)
      : String(error);
  const parsed = parseTransferFailure(raw);
  return {
    code: parsed.reason ?? fallbackCode,
    message: sanitizeText(parsed.message, FAILURE_MAX),
  };
}

/** 打ち切りで、実行の待ちを終えるための目印。 */
class AbortedByTimeout extends Error {
  constructor() {
    super("the extension did not respond to cancel");
    this.name = "AbortedByTimeout";
  }
}

function isAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

/** 打ち切り（10 秒）か、ホストが応じない拡張機能を打ち切ったとき。 */
function isUnresponsive(error: unknown): boolean {
  return (
    error instanceof AbortedByTimeout ||
    (typeof error === "object" &&
      error !== null &&
      (error as { kind?: unknown }).kind === "unresponsive")
  );
}

let runCounter = 0;

export function createTransferRunner(deps: TransferRunnerDeps): TransferRunner {
  const now = deps.now ?? Date.now;
  const rawLog = deps.log ?? consoleTransferLog;
  /** 実行（拡張機能・porter・実行 ID）を付けて出す。ログの失敗は実行に影響させない。 */
  const log = (event: string, fields: TransferLogFields = {}) => {
    if (run === null) return;
    try {
      rawLog(event, {
        extension: run.request.porter.extId,
        porter: run.porter,
        session: run.id,
        kind: run.kind,
        ...fields,
      });
    } catch {
      // 無視
    }
  };
  const listeners = new Set<() => void>();
  let run: TransferRun | null = null;
  let controller: AbortController | null = null;
  const progressMs = deps.progressMs ?? PROGRESS_MS;
  const abortTimeoutMs = deps.abortTimeoutMs ?? ABORT_TIMEOUT_MS;
  /** 打ち切りの待ちを終わらせる（実行ごと）。 */
  let giveUp: ((error: Error) => void) | null = null;
  let giveUpPromise: Promise<never> | null = null;
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  /** まとめている進捗（最新だけ）。 */
  let progressTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingProgress: {
    fraction: number | null;
    message: string | undefined;
  } | null = null;
  /** 実行の終わり（`cancel()` が待つ）。 */
  let settled: Promise<unknown> = Promise.resolve();

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  const update = (patch: Partial<TransferRun>) => {
    if (run === null) return;
    const before = run.phase;
    run = { ...run, ...patch };
    if (patch.phase !== undefined && patch.phase !== before)
      log("phase", {
        from: before,
        to: patch.phase,
        elapsed_ms: now() - run.startedAt,
      });
    emit();
  };
  const isActive = () => run !== null && ACTIVE.has(run.phase);

  function finish(report: RunReport): RunReport {
    const phase: TransferRunPhase =
      report.outcome === "done"
        ? "done"
        : report.outcome === "cancelled"
          ? "cancelled"
          : report.outcome === "aborted"
            ? "aborted"
            : "failed";
    stopTimers();
    log("finished", {
      outcome: report.outcome,
      reason: report.failure?.code,
      count: report.count,
      skipped_kinds: report.skipped.length,
    });
    update({ phase, finishedAt: now(), report });
    return report;
  }

  const failed = (failure: RunFailure): RunReport =>
    finish({ outcome: "failed", count: 0, skipped: [], failure });

  /** 実行の記録を作る（同時に 1 つ）。 */
  function begin(
    kind: "export" | "import",
    request: ExportRunRequest | ImportRunRequest,
  ): AbortController {
    if (isActive()) throw new TransferBusyError();
    runCounter += 1;
    run = {
      id: `run-${runCounter}`,
      kind,
      porter: request.porter.key,
      request,
      phase: "preparing",
      fraction: null,
      message: undefined,
      startedAt: now(),
    };
    controller = new AbortController();
    giveUpPromise = new Promise<never>((_, reject) => {
      giveUp = reject;
    });
    // 待たれないままの拒否が、未処理の拒否にならないように
    giveUpPromise.catch(() => {});
    emit();
    return controller;
  }

  const normalize = (
    fraction: number | null,
    message: string | undefined,
  ): { fraction: number | null; message: string | undefined } => ({
    fraction:
      fraction === null || !Number.isFinite(fraction)
        ? null
        : Math.min(1, Math.max(0, fraction)),
    message:
      message === undefined ? undefined : sanitizeText(message, MESSAGE_MAX),
  });

  const clearProgress = () => {
    if (progressTimer !== undefined) clearTimeout(progressTimer);
    progressTimer = undefined;
    pendingProgress = null;
  };

  const flushProgress = () => {
    progressTimer = undefined;
    const next = pendingProgress;
    pendingProgress = null;
    if (next !== null && isActive()) update(next);
  };

  /** 最初の報告はすぐ反映し、続く報告は、最新の 1 つだけを `progressMs` ごとに反映する。 */
  const onProgress = (
    fraction: number | null,
    message: string | undefined,
  ): void => {
    if (!isActive()) return;
    const next = normalize(fraction, message);
    if (progressMs <= 0) {
      update(next);
      return;
    }
    if (progressTimer === undefined) {
      update(next);
      progressTimer = setTimeout(flushProgress, progressMs);
      return;
    }
    pendingProgress = next;
  };

  /** 枠の中の実装を呼ぶ。キャンセルから 10 秒たったら、待つのをやめる。 */
  const callHost = <T>(call: Promise<T>): Promise<T> =>
    giveUpPromise === null ? call : Promise.race([call, giveUpPromise]);

  const stopTimers = () => {
    clearProgress();
    if (abortTimer !== undefined) clearTimeout(abortTimer);
    abortTimer = undefined;
    giveUp = null;
    giveUpPromise = null;
  };

  async function startExport(request: ExportRunRequest): Promise<RunReport> {
    const abortController = begin("export", request);
    const done = runExport(request, abortController.signal);
    settled = done;
    return done;
  }

  async function startImport(request: ImportRunRequest): Promise<RunReport> {
    const abortController = begin("import", request);
    const done = runImport(request, abortController.signal);
    settled = done;
    return done;
  }

  async function cancel(): Promise<void> {
    if (!isActive() || controller === null) return;
    if (run?.phase === "cancelling") {
      await settled.catch(() => {});
      return;
    }
    const extId = run?.request.porter.extId;
    log("cancel_requested", { abort_timeout_ms: abortTimeoutMs });
    update({ phase: "cancelling" });
    controller.abort();
    // 応じない実装は、時間が来たら打ち切る（裏の枠を作り直し、待つのをやめる）
    abortTimer = setTimeout(() => {
      abortTimer = undefined;
      log("abort_timeout", { abort_timeout_ms: abortTimeoutMs });
      void (async () => {
        try {
          if (extId !== undefined) await deps.host.terminate?.(extId);
        } catch {
          // 作り直しの失敗は、打ち切りを止めない
          log("terminate_failed");
        }
        giveUp?.(new AbortedByTimeout());
      })();
    }, abortTimeoutMs);
    await settled.catch(() => {});
  }

  async function runExport(
    request: ExportRunRequest,
    signal: AbortSignal,
  ): Promise<RunReport> {
    const { extId } = request.porter;
    const localId = request.porter.key.slice(extId.length + 1);
    let session: string | null = null;
    /** 枠の中の実装を呼んでいるあいだ（その拡張機能の失敗を、コアの失敗と分ける）。 */
    let fromHost = false;
    const abort = async () => {
      if (session === null) return;
      try {
        await deps.port.exportAbort(extId, session);
      } catch {
        // 後始末の失敗は、元の失敗を隠さない
        log("cleanup_failed", { step: "export_abort" });
      }
    };

    try {
      const scope = await deps.port.resolveScope(request.scope);
      if (scope.asset_ids.length === 0) {
        return failed({ code: "empty_scope", message: "no assets to export" });
      }
      const opened = await deps.port.exportOpen(
        extId,
        localId,
        request.location,
        request.porter.output,
        request.overwriteConfirmed,
      );
      session = opened.session;
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      update({ phase: "running" });

      fromHost = true;
      const result = await callHost(
        deps.host.runExport({
          extId,
          localId,
          session: opened.session,
          assetIds: scope.asset_ids,
          labelIds: request.scope.labelIds ?? null,
          destination: request.location,
          options: request.options,
          signal,
          onProgress,
        }),
      );

      fromHost = false;
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      update({ phase: "finalizing" });
      await deps.port.exportFinish(extId, opened.session);
      return finish({
        outcome: "done",
        count: result.written,
        skipped: mergeSkipped(result.skipped),
      });
    } catch (error) {
      await abort();
      if (isUnresponsive(error)) {
        return finish({ outcome: "aborted", count: 0, skipped: [] });
      }
      if (isAbort(error) || signal.aborted) {
        return finish({ outcome: "cancelled", count: 0, skipped: [] });
      }
      if (fromHost) {
        // 枠・拡張機能の失敗は、その拡張機能の失敗として扱う（文は、そのまま浄化して見せる）
        const text = error instanceof Error ? error.message : String(error);
        return failed({
          code: "extension_failed",
          message: sanitizeText(text, FAILURE_MAX),
        });
      }
      return failed(failureOf(error, "failed"));
    }
  }

  /** 拡張機能による「アセットの追加」。作業場は使わず、入力のセッションに追加先を結ぶ。書いたものは、失敗・中止でも登録する。 */
  async function runAssetImport(
    request: ImportRunRequest,
    signal: AbortSignal,
  ): Promise<RunReport> {
    const { extId } = request.porter;
    const localId = request.porter.key.slice(extId.length + 1);
    const target = request.assets;
    if (target === undefined) {
      return finish({
        outcome: "failed",
        count: 0,
        skipped: [],
        failure: { code: "invalid_request", message: "no destination" },
      });
    }
    let session: string | null = null;
    let attached = false;
    let fromHost = false;
    let report: RunReport;
    let assets: AssetAddDone | undefined;
    try {
      session = (
        await deps.port.importOpen(
          extId,
          localId,
          request.location,
          request.porter.input,
        )
      ).session;
      await deps.port.importAssetsAttach(
        extId,
        session,
        target.dest,
        target.conflict,
      );
      attached = true;
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      update({ phase: "running" });

      fromHost = true;
      const result = await callHost(
        deps.host.runImport({
          extId,
          localId,
          session,
          source: request.location,
          options: request.options,
          signal,
          onProgress,
        }),
      );
      fromHost = false;
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      report = {
        outcome: "done",
        count: result.created,
        skipped: mergeSkipped(result.skipped),
      };
    } catch (error) {
      if (isUnresponsive(error)) {
        report = { outcome: "aborted", count: 0, skipped: [] };
      } else if (isAbort(error) || signal.aborted) {
        report = { outcome: "cancelled", count: 0, skipped: [] };
      } else if (fromHost) {
        const text = error instanceof Error ? error.message : String(error);
        report = {
          outcome: "failed",
          count: 0,
          skipped: [],
          failure: {
            code: "extension_failed",
            message: sanitizeText(text, FAILURE_MAX),
          },
        };
      } else {
        report = {
          outcome: "failed",
          count: 0,
          skipped: [],
          failure: failureOf(error, "failed"),
        };
      }
    } finally {
      // 書いたものは、失敗・中止でもファイルとして残っている。登録して、画面に出す。
      if (session !== null && attached) {
        update({ phase: "finalizing" });
        try {
          assets = await deps.port.importAssetsFinish(extId, session);
        } catch {
          log("cleanup_failed", { step: "import_assets_finish" });
        }
      }
      if (session !== null) {
        try {
          await deps.port.importClose(extId, session);
        } catch {
          log("cleanup_failed", { step: "import_close" });
        }
      }
    }
    if (assets !== undefined) report = { ...report, assets };
    return finish(report);
  }

  async function runImport(
    request: ImportRunRequest,
    signal: AbortSignal,
  ): Promise<RunReport> {
    if (request.porter.target === "assets") {
      return runAssetImport(request, signal);
    }
    const { extId } = request.porter;
    const localId = request.porter.key.slice(extId.length + 1);
    let stage: string | null = null;
    let session: string | null = null;
    let committed = false;
    /** 枠の中の実装を呼んでいるあいだ（その拡張機能の失敗を、コアの失敗と分ける）。 */
    let fromHost = false;
    let report: RunReport;
    try {
      stage = (await deps.port.importStageBegin(extId, request.porter.title))
        .stage;
      session = (
        await deps.port.importOpen(
          extId,
          localId,
          request.location,
          request.porter.input,
        )
      ).session;
      if (signal.aborted) throw new DOMException("aborted", "AbortError");
      update({ phase: "running" });

      fromHost = true;
      const result = await callHost(
        deps.host.runImport({
          extId,
          localId,
          session,
          stage,
          source: request.location,
          options: request.options,
          signal,
          onProgress,
        }),
      );
      fromHost = false;
      if (signal.aborted) throw new DOMException("aborted", "AbortError");

      update({ phase: "finalizing" });
      await deps.port.importStageCommit(stage);
      committed = true;
      report = {
        outcome: "done",
        count: result.created,
        skipped: mergeSkipped(result.skipped),
      };
    } catch (error) {
      if (isUnresponsive(error)) {
        report = { outcome: "aborted", count: 0, skipped: [] };
      } else if (isAbort(error) || signal.aborted) {
        report = { outcome: "cancelled", count: 0, skipped: [] };
      } else if (fromHost) {
        const text = error instanceof Error ? error.message : String(error);
        report = {
          outcome: "failed",
          count: 0,
          skipped: [],
          failure: {
            code: "extension_failed",
            message: sanitizeText(text, FAILURE_MAX),
          },
        };
      } else {
        report = {
          outcome: "failed",
          count: 0,
          skipped: [],
          failure: failureOf(error, "failed"),
        };
      }
    } finally {
      // 確定できなかったときは、必ず作業場を捨てる（DB には何も書いていない）。
      // 終わりを知らせる前に済ませる（編集の抑止が外れてから、次の実行を許す）。後始末の失敗は、元の失敗を隠さない。
      if (stage !== null && !committed) {
        try {
          await deps.port.importStageAbort(stage);
        } catch {
          // 無視
          log("cleanup_failed", { step: "import_stage_abort" });
        }
      }
      if (session !== null) {
        try {
          await deps.port.importClose(extId, session);
        } catch {
          // 無視
          log("cleanup_failed", { step: "import_close" });
        }
      }
    }
    return finish(report);
  }

  return {
    current: () => run,
    isActive,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    startExport,
    startImport,
    cancel,
  };
}

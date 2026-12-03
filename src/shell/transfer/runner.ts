// 書き出し・取り込みの実行（`TransferRunner`。specs/012-import-export/data-model.md の TransferRun・RunReport）。
// 同時に 1 つ（FR-023）。書き出しの経路: 対象の解決 → `export_open` → 枠で `export` → `export_finish`。
// 失敗・例外・中断では `export_abort` で一時の場所を捨てる（DB・出力先は変わらない）。
// ホスト（`src/host`）は構造で受ける（シェルがホストを import しない）。
import { sanitizeText } from "../sanitize-text";
import {
  parseTransferFailure,
  type TransferPort,
  type TransferScope,
} from "./port";

const REASON_MAX = 200;
const MESSAGE_MAX = 200;
const FAILURE_MAX = 500;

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

export interface TransferRun {
  id: string;
  kind: "export" | "import";
  /** `PorterEntry.key`。 */
  porter: string;
  request: ExportRunRequest;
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
}

export interface TransferRunnerDeps {
  port: TransferPort;
  host: TransferRunHost;
  now?: () => number;
}

export class TransferBusyError extends Error {
  readonly code = "busy";
  constructor() {
    super("a transfer is already running");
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

function isAbort(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

let runCounter = 0;

export function createTransferRunner(deps: TransferRunnerDeps): TransferRunner {
  const now = deps.now ?? Date.now;
  const listeners = new Set<() => void>();
  let run: TransferRun | null = null;

  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  const update = (patch: Partial<TransferRun>) => {
    if (run === null) return;
    run = { ...run, ...patch };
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
    update({ phase, finishedAt: now(), report });
    return report;
  }

  const failed = (failure: RunFailure): RunReport =>
    finish({ outcome: "failed", count: 0, skipped: [], failure });

  async function startExport(request: ExportRunRequest): Promise<RunReport> {
    if (isActive()) throw new TransferBusyError();
    runCounter += 1;
    run = {
      id: `run-${runCounter}`,
      kind: "export",
      porter: request.porter.key,
      request,
      phase: "preparing",
      fraction: null,
      message: undefined,
      startedAt: now(),
    };
    emit();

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
      update({ phase: "running" });

      fromHost = true;
      const result = await deps.host.runExport({
        extId,
        localId,
        session: opened.session,
        assetIds: scope.asset_ids,
        labelIds: request.scope.labelIds ?? null,
        destination: request.location,
        options: request.options,
        signal: new AbortController().signal,
        onProgress: (fraction, message) =>
          update({
            fraction:
              fraction === null || !Number.isFinite(fraction)
                ? null
                : Math.min(1, Math.max(0, fraction)),
            message:
              message === undefined
                ? undefined
                : sanitizeText(message, MESSAGE_MAX),
          }),
      });

      fromHost = false;
      update({ phase: "finalizing" });
      await deps.port.exportFinish(extId, opened.session);
      return finish({
        outcome: "done",
        count: result.written,
        skipped: mergeSkipped(result.skipped),
      });
    } catch (error) {
      await abort();
      if (isAbort(error)) {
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

  return {
    current: () => run,
    isActive,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    startExport,
  };
}

// 登録された `ExporterImpl`・`ImporterImpl` を、その拡張機能の裏の枠の中で呼ぶ（T021。research.md R3・R8）。
// ホスト側は、`ExportContext`/`ImportContext` の素（関数を含まない値）だけを枠へ送る。
// `signal`・`progress`・`writeFile`・`readFile` は、枠の中（`packages/frame-runtime`）で組み立てる。
// キャンセルは、枠の `signal` を `abort` する。拡張機能が止まるまで待つ（10 秒の打ち切りは、呼び出し側が `terminate` で行う）。
// 枠からの進捗は、1 秒に 20 回まで（超えたら捨てる）。
import { sanitizeText } from "../shell/sanitize-text";
import {
  consoleTransferLog,
  type TransferDebugLog,
} from "../shell/transfer/debug-log";
import { ChannelError } from "./channel";

/** 進捗の文の長さの上限。 */
export const MAX_PROGRESS_MESSAGE_CHARS = 200;
/** 枠からの進捗を受ける上限（1 秒あたりの回数）。 */
export const MAX_PROGRESS_PER_SECOND = 20;

export type TransferFailureKind = "failed" | "unresponsive";

/** 拡張機能（またはその枠）の失敗。ホストは落とさず、この失敗として返す。 */
export class TransferHostError extends Error {
  constructor(
    readonly kind: TransferFailureKind,
    message: string,
  ) {
    super(message);
    this.name = "TransferHostError";
  }
}

export interface SkippedDto {
  reason: string;
  count: number;
}
export interface ExportResultDto {
  written: number;
  skipped: SkippedDto[];
}
export interface ImportResultDto {
  created: number;
  skipped: SkippedDto[];
}

/** 進捗の受け口。`fraction` は 0〜1、分からなければ `null`。 */
export type ProgressSink = (
  fraction: number | null,
  message: string | undefined,
) => void;

export interface TransferFrame {
  call(
    m: string,
    a: unknown,
    options?: { timeoutMs?: number | null },
  ): Promise<unknown>;
}

/** 取り込みの作業場への振り分け（`HostApi.importStaging`）。 */
export interface TransferStaging {
  begin(extId: string, stage: string): void;
  finish(extId: string): Promise<void>;
  discard(extId: string): void;
}

export interface TransferHostDeps {
  /** 実行の直前に、その拡張機能だけを起動する（`explicit`: 制限モードでも通す）。 */
  activate(id: string, options: { explicit: boolean }): Promise<void>;
  /** 裏の枠。作れなければ `undefined`。 */
  background(extensionId: string): Promise<TransferFrame | undefined>;
  /** 取り込みの書き込みを、作業場へ振り分ける。 */
  staging?: TransferStaging;
  /** 打ち切りで、その拡張機能の裏の枠を作り直す（`isolation` の `removeFrames` と同じ手段）。 */
  recreateFrame?(extId: string): Promise<void> | void;
  now?: () => number;
  /** debug ログ（既定は開発時だけ `console.debug`）。中身・パスは渡さない。 */
  log?: TransferDebugLog;
}

interface RequestBase {
  extId: string;
  /** 拡張機能が `register` した局所名。 */
  localId: string;
  session: string;
  options: Record<string, unknown>;
  signal: AbortSignal;
  onProgress: ProgressSink;
}

export interface ExportRequest extends RequestBase {
  assetIds: string[];
  labelIds: string[] | null;
  /** 表示用の文字列。書き込みには使えない。 */
  destination: string;
}

export interface ImportRequest extends RequestBase {
  /** 取り込みの作業場（`import_stage_begin` の結果）。あれば、実行中の書き込みを作業場へ振り分ける。 */
  stage?: string;
  /** 表示用の文字列。読み込みには使えない。 */
  source: string;
}

export interface TransferHost {
  runExport(request: ExportRequest): Promise<ExportResultDto>;
  runImport(request: ImportRequest): Promise<ImportResultDto>;
  /** 枠からの進捗の報告を、実行中のセッションの受け口へ渡す。実行中でなければ無視する。1 秒に 20 回まで。 */
  deliverProgress(session: string, value: unknown): void;
  /**
   * 応じない拡張機能を打ち切る: 裏の枠を作り直し、その拡張機能の実行中の呼び出しを、`unresponsive` の失敗で終える。
   * 次の実行は、枠を作り直して始まる。
   */
  terminate(extId: string): Promise<void>;
}

function isSkipped(v: unknown): v is SkippedDto {
  if (typeof v !== "object" || v === null) return false;
  const s = v as Record<string, unknown>;
  return typeof s.reason === "string" && typeof s.count === "number";
}

function skippedList(v: unknown): SkippedDto[] | null {
  return Array.isArray(v) && v.every(isSkipped) ? (v as SkippedDto[]) : null;
}

function toExportResult(v: unknown): ExportResultDto {
  const r = (typeof v === "object" && v !== null ? v : {}) as Record<
    string,
    unknown
  >;
  const skipped = skippedList(r.skipped);
  if (typeof r.written !== "number" || skipped === null)
    throw new TransferHostError("failed", "invalid export result");
  return { written: r.written, skipped };
}

function toImportResult(v: unknown): ImportResultDto {
  const r = (typeof v === "object" && v !== null ? v : {}) as Record<
    string,
    unknown
  >;
  const skipped = skippedList(r.skipped);
  if (typeof r.created !== "number" || skipped === null)
    throw new TransferHostError("failed", "invalid import result");
  return { created: r.created, skipped };
}

let tokenCounter = 0;

export function createTransferHost(deps: TransferHostDeps): TransferHost {
  const sinks = new Map<string, ProgressSink>();
  const now = deps.now ?? Date.now;
  const rawLog = deps.log ?? consoleTransferLog;
  const log: TransferDebugLog = (event, fields) => {
    try {
      rawLog(event, fields);
    } catch {
      // ログの失敗は実行に影響させない
    }
  };
  /** セッションごとに、上限で捨てた進捗の数（実行の終わりに 1 行で出す）。 */
  const dropped = new Map<string, number>();
  /** セッションごとの、直近 1 秒に受けた時刻。 */
  const recent = new Map<string, number[]>();
  /** 実行中の呼び出しを、打ち切りで終わらせる口（拡張機能 ID ごと）。 */
  const killers = new Map<string, Set<(error: Error) => void>>();

  async function run(
    request: RequestBase,
    kind: "exporters" | "importers",
    member: "export" | "import",
    context: Record<string, unknown>,
  ): Promise<unknown> {
    // 受け口は、最初の await より前に結ぶ（起動中の進捗も取りこぼさない）。
    sinks.set(request.session, request.onProgress);
    let kill: (error: Error) => void = () => {};
    const killed = new Promise<never>((_, reject) => {
      kill = reject;
    });
    killed.catch(() => {});
    const set = killers.get(request.extId) ?? new Set();
    set.add(kill);
    killers.set(request.extId, set);
    const started = now();
    const base = {
      extension: request.extId,
      porter: `${request.extId}/${request.localId}`,
      session: request.session,
      member,
    };
    log("host_call_start", base);
    try {
      const result = await Promise.race([
        runInFrame(request, kind, member, context),
        killed,
      ]);
      log("host_call_done", { ...base, elapsed_ms: now() - started });
      return result;
    } catch (error) {
      log("host_call_failed", {
        ...base,
        elapsed_ms: now() - started,
        reason:
          error instanceof TransferHostError
            ? error.kind
            : error instanceof DOMException && error.name === "AbortError"
              ? "aborted"
              : "error",
      });
      throw error;
    } finally {
      const droppedCount = dropped.get(request.session) ?? 0;
      if (droppedCount > 0)
        log("progress_dropped", {
          extension: request.extId,
          porter: `${request.extId}/${request.localId}`,
          session: request.session,
          dropped: droppedCount,
          limit_per_second: MAX_PROGRESS_PER_SECOND,
        });
      dropped.delete(request.session);
      sinks.delete(request.session);
      recent.delete(request.session);
      set.delete(kill);
      if (set.size === 0) killers.delete(request.extId);
    }
  }

  async function runInFrame(
    request: RequestBase,
    kind: "exporters" | "importers",
    member: "export" | "import",
    context: Record<string, unknown>,
  ): Promise<unknown> {
    if (request.signal.aborted) throw new DOMException("aborted", "AbortError");
    let frame: TransferFrame | undefined;
    try {
      await deps.activate(request.extId, { explicit: true });
      frame = await deps.background(request.extId);
    } catch (error) {
      throw new TransferHostError(
        "failed",
        error instanceof Error ? error.message : String(error),
      );
    }
    if (frame === undefined) throw new TransferHostError("failed", "no frame");
    if (request.signal.aborted) throw new DOMException("aborted", "AbortError");

    tokenCounter += 1;
    const token = `transfer-${tokenCounter}`;
    const live = frame;
    const onAbort = () => {
      void live.call("abort", { token }).catch(() => {});
    };
    // 拡張機能が止まるまで待つ（応じないときは、呼び出し側が `terminate` で打ち切る）。
    request.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const invoked = live
        .call(
          "invoke",
          {
            kind,
            localId: request.localId,
            member,
            args: [context],
            withSignal: token,
          },
          // 書き出し・取り込みは長くかかってよい。中止と 10 秒の打ち切りは runner が行う
          { timeoutMs: null },
        )
        .catch((error: unknown) => {
          const text =
            error instanceof ChannelError || error instanceof Error
              ? error.message
              : String(error);
          throw new TransferHostError("failed", text);
        });
      let result: unknown;
      try {
        result = await invoked;
      } catch (error) {
        // 中止したあとの失敗は、中止として扱う（拡張機能が中断で投げる例外を、失敗にしない）
        if (request.signal.aborted)
          throw new DOMException("aborted", "AbortError");
        throw error;
      }
      if (request.signal.aborted)
        throw new DOMException("aborted", "AbortError");
      return result;
    } finally {
      request.signal.removeEventListener("abort", onAbort);
    }
  }

  return {
    async runExport(request) {
      return toExportResult(
        await run(request, "exporters", "export", {
          assetIds: request.assetIds,
          labelIds: request.labelIds,
          destination: request.destination,
          options: request.options,
          session: request.session,
        }),
      );
    },
    async runImport(request) {
      const { staging } = deps;
      const staged = request.stage !== undefined && staging !== undefined;
      if (staged) staging.begin(request.extId, request.stage as string);
      try {
        const result = toImportResult(
          await run(request, "importers", "import", {
            source: request.source,
            options: request.options,
            session: request.session,
          }),
        );
        // 溜めた分を送り切る（送れなかったら、取り込みの失敗）
        if (staged) await staging.finish(request.extId);
        return result;
      } catch (error) {
        if (staged) staging.discard(request.extId);
        throw error;
      }
    },
    async terminate(extId) {
      const set = killers.get(extId);
      log("terminate", {
        extension: extId,
        running_calls: set?.size ?? 0,
      });
      for (const kill of [...(set ?? [])]) {
        kill(new TransferHostError("unresponsive", "no response to cancel"));
      }
      await deps.recreateFrame?.(extId);
    },
    deliverProgress(session, value) {
      const sink = sinks.get(session);
      if (sink === undefined) return;
      // 1 秒に 20 回まで（超えた分は捨てる）。画面を、枠の洪水から守る。
      const t = now();
      const times = (recent.get(session) ?? []).filter((at) => t - at < 1000);
      if (times.length >= MAX_PROGRESS_PER_SECOND) {
        recent.set(session, times);
        dropped.set(session, (dropped.get(session) ?? 0) + 1);
        return;
      }
      times.push(t);
      recent.set(session, times);
      const v = (typeof value === "object" && value !== null ? value : {}) as {
        fraction?: unknown;
        message?: unknown;
      };
      const fraction =
        typeof v.fraction === "number" && Number.isFinite(v.fraction)
          ? Math.min(1, Math.max(0, v.fraction))
          : null;
      const message =
        typeof v.message === "string"
          ? sanitizeText(v.message, MAX_PROGRESS_MESSAGE_CHARS)
          : undefined;
      sink(fraction, message);
    },
  };
}

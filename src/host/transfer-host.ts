// 登録された `ExporterImpl`・`ImporterImpl` を、その拡張機能の裏の枠の中で呼ぶ（T021。research.md R3・R8）。
// ホスト側は、`ExportContext`/`ImportContext` の素（関数を含まない値）だけを枠へ送る。
// `signal`・`progress`・`writeFile`・`readFile` は、枠の中（`packages/frame-runtime`）で組み立てる。
// 10 秒の打ち切り・進捗の表示・キャンセルの操作は、呼び出し側（US4）が行う。
import { sanitizeText } from "../shell/sanitize-text";
import { ChannelError } from "./channel";

/** 進捗の文の長さの上限。 */
export const MAX_PROGRESS_MESSAGE_CHARS = 200;

export type TransferFailureKind = "failed";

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
  call(m: string, a: unknown): Promise<unknown>;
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
  /** 枠からの進捗の報告を、実行中のセッションの受け口へ渡す。実行中でなければ無視する。 */
  deliverProgress(session: string, value: unknown): void;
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

  async function run(
    request: RequestBase,
    kind: "exporters" | "importers",
    member: "export" | "import",
    context: Record<string, unknown>,
  ): Promise<unknown> {
    // 受け口は、最初の await より前に結ぶ（起動中の進捗も取りこぼさない）。
    sinks.set(request.session, request.onProgress);
    try {
      return await runInFrame(request, kind, member, context);
    } finally {
      sinks.delete(request.session);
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
    let rejectAborted: (e: unknown) => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      rejectAborted = reject;
    });
    const abortListener = () => {
      onAbort();
      rejectAborted(new DOMException("aborted", "AbortError"));
    };
    request.signal.addEventListener("abort", abortListener, { once: true });
    try {
      const invoked = live
        .call("invoke", {
          kind,
          localId: request.localId,
          member,
          args: [context],
          withSignal: token,
        })
        .catch((error: unknown) => {
          const text =
            error instanceof ChannelError || error instanceof Error
              ? error.message
              : String(error);
          throw new TransferHostError("failed", text);
        });
      return await Promise.race([invoked, aborted]);
    } finally {
      request.signal.removeEventListener("abort", abortListener);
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
    deliverProgress(session, value) {
      const sink = sinks.get(session);
      if (sink === undefined) return;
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

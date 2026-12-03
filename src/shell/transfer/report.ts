// 実行の結果と失敗の出力（T029。FR-025）。文字は `sanitizeText` を通す（拡張機能が決める文字を含むため）。
// 失敗は、通知（error）・「問題」・「出力」へ。完了は通知（info。スキップがあれば warn）。
import { format, t } from "../../i18n";
import { sanitizeText } from "../sanitize-text";
import type { NotifyLevel, ProblemSink } from "../types";
import type { RunReport } from "./runner";

const TITLE_MAX = 80;
const TEXT_MAX = 600;

/** 結果の文の元になる、実行の情報。 */
export interface ReportContext {
  kind: "export" | "import";
  /** 形式の表示名。 */
  porterTitle: string;
  /** 拡張機能 ID（「問題」「出力」の発生元）。 */
  extId: string;
}

export interface ReportSummary {
  level: NotifyLevel;
  /** 1 行の結果（完了の件数・失敗の理由・中止）。 */
  text: string;
  /** スキップの理由ごとの件数の行。 */
  skipped: string[];
}

export interface ReportSinks {
  notify(level: NotifyLevel, text: string, options?: { source?: string }): void;
  problem: ProblemSink;
  /** 「出力」へ 1 行（拡張機能の ID・レベル・本文）。 */
  log(extId: string, level: "info" | "warn" | "error", message: string): void;
}

/** 画面と通知に出す文を作る。 */
export function summarizeReport(
  report: RunReport,
  context: ReportContext,
): ReportSummary {
  const title = sanitizeText(context.porterTitle, TITLE_MAX);
  const skipped = report.skipped.map((item) =>
    format(t("transfer.report.skipped"), {
      reason: sanitizeText(item.reason, TEXT_MAX),
      count: item.count,
    }),
  );
  const exporting = context.kind === "export";
  if (report.outcome === "done") {
    return {
      level: skipped.length > 0 ? "warn" : "info",
      text: format(
        t(
          exporting
            ? "transfer.report.exportDone"
            : "transfer.report.importDone",
        ),
        { title, count: report.count },
      ),
      skipped,
    };
  }
  if (report.outcome === "cancelled" || report.outcome === "aborted") {
    return {
      level: "warn",
      text: t(
        report.outcome === "cancelled"
          ? "transfer.report.cancelled"
          : "transfer.report.aborted",
      ),
      skipped,
    };
  }
  return {
    level: "error",
    text: format(
      t(
        exporting
          ? "transfer.report.exportFailed"
          : "transfer.report.importFailed",
      ),
      {
        title,
        message: sanitizeText(report.failure?.message ?? "", TEXT_MAX),
      },
    ),
    skipped,
  };
}

/** 結果を、通知・「問題」・「出力」へ出す。 */
export function reportRun(
  report: RunReport,
  context: ReportContext,
  sinks: ReportSinks,
): void {
  const summary = summarizeReport(report, context);
  const lines = [summary.text, ...summary.skipped];
  sinks.notify(summary.level, summary.text, { source: context.extId });
  for (const line of lines) {
    sinks.log(
      context.extId,
      summary.level === "info" ? "info" : summary.level,
      line,
    );
  }
  if (report.outcome === "failed") {
    // 拡張機能の失敗はその拡張機能の問題、コアの失敗（出力先・上限など）はコマンドの失敗として出す。
    sinks.problem({
      code:
        report.failure?.code === "extension_failed"
          ? "extension.failure"
          : "command.failed",
      source:
        report.failure?.code === "extension_failed"
          ? context.extId
          : `core.project.${context.kind}`,
      message: summary.text,
      ...(report.failure === undefined ? {} : { detail: report.failure.code }),
    });
  }
}

// ボトムパネルの「ジョブ」「問題」を `ViewRegistry` に結ぶ（サイドバーの `extensions/register.ts` と同じ流儀）。
// 同じ ID の登録で、コアの空の状態の案内が中身に差し替わる。
import { createComponent } from "solid-js";
import type { ExtensionsPort } from "../extensions/port";
import type { ExtensionStore } from "../extensions/store";
import type { ViewRegistry } from "../layout/views";
import type { LogLevelStore } from "../log-level";
import { problemStore } from "../problems";
import type { StatusStore } from "../status/store";
import type { TrustStore } from "../trust/store";
import type { Context, Disposable, ShellProblem } from "../types";
import {
  type BlockedProblems,
  createBlockedProblems,
} from "./blocked-problems";
import { JobsView } from "./JobsView";
import {
  bindJobStatus,
  createJobStore,
  type JobStore,
  type TransferJobSource,
} from "./jobs";
import { OutputToolbar, OutputView } from "./OutputView";
import {
  createOutputStore,
  type OutputStore,
  outputSubscriber,
} from "./output";
import { ProblemsView } from "./ProblemsView";
import { createProblemStore, mergeGroups, type ProblemStore } from "./problems";
import {
  createShellProblemGroups,
  groupRegistryProblems,
} from "./problems-merge";

export interface RegisterPanelViewsOptions {
  views: ViewRegistry;
  port: ExtensionsPort;
  /** 拡張機能の表示名（浄化済み）に使う。サイドバーのものと同じストア。 */
  extensions: ExtensionStore;
  status: StatusStore;
  /** `projectOpen` が false になったら、ジョブの一覧を空にする。 */
  ctx: Context;
  /**
   * 問題の [出力を開く] のあとに呼ぶ（ボトムパネルの「出力」を前に出す）。
   * 出力ビューで、その拡張機能を選ぶのは、ここで済ませる。
   */
  onOpenOutput?: (extId: string) => void;
  /** ログレベルの下限（設定 `ui.logLevel`）。これより低い行は、「出力」に出さない。設定の詳細設定で変える。 */
  logLevel?: Pick<LogLevelStore, "level" | "set"> | undefined;
  /** 問題の [拡張機能を開く]（サイドバーの該当の拡張機能を選んで表示する）。 */
  onOpenExtension?: ((extId: string) => void) | undefined;
  /** 書き出し・取り込みの実行。渡すと、「ジョブ」に `kind: "transfer"` の行を出す。 */
  transfer?: TransferJobSource | undefined;
  /** シェルの問題の集まり。既定は `problemStore`。 */
  shellProblems?:
    | {
        list(): ShellProblem[];
        subscribe(listener: () => void): () => void;
      }
    | undefined;
  /** 問題の [信頼を選ぶ]。 */
  onChooseTrust?: () => void;
  /** 信頼のストア。渡すと、起動の遮断の問題を出し、プロジェクトを閉じたときにジョブを空にする。 */
  trust?: Pick<TrustStore, "state" | "subscribe" | "onClosed">;
}

export function registerPanelViews(
  options: RegisterPanelViewsOptions,
): Disposable & {
  jobs: JobStore;
  problems: ProblemStore;
  /** 出力ビューのストア（拡張機能の選択・読み直し）。 */
  output: OutputStore;
  /** 起動の遮断の問題（`trust` を渡したときだけ）。Python 要求の失敗は `reportFailure` で渡す。 */
  blocked: BlockedProblems | null;
} {
  const { views, port, extensions } = options;
  const jobs = createJobStore({
    port,
    ...(options.transfer ? { transfer: options.transfer } : {}),
  });
  const blocked = options.trust
    ? createBlockedProblems({ trust: options.trust, extensions })
    : null;
  const shell = createShellProblemGroups(options.shellProblems ?? problemStore);
  // 起動の遮断・登録簿（サイドバーの行の問題）・シェルの問題を、Python の問題に重ねる。
  const problems = createProblemStore({
    port,
    extraGroups: () =>
      mergeGroups(
        blocked ? blocked.groups() : [],
        groupRegistryProblems(extensions.rows()),
        shell.groups(),
      ),
  });
  const output = createOutputStore({
    port,
    subscribeOutput: outputSubscriber(port),
    ids: () => extensions.rows().map((row) => row.id),
    level: options.logLevel?.level,
  });
  void output.refresh();
  const openOutput = (extId: string) => {
    void output.select(extId);
    options.onOpenOutput?.(extId);
  };
  const offClosed = options.trust?.onClosed(() => jobs.reset());
  void jobs.refresh();
  void problems.refresh();

  const offStatus = bindJobStatus(jobs, options.status);
  const watch = options.ctx.watch(
    () => options.ctx.get("projectOpen") === true,
    (open) => {
      if (!open) jobs.reset();
    },
  );

  const outputRegistration = views.register({
    id: "output",
    title: { key: "view.output.title" },
    icon: "$(output)",
    location: "panel",
    source: "core",
    headerActions: () =>
      createComponent(OutputToolbar, {
        store: output,
        extensions,
      }),
    render: () => createComponent(OutputView, { store: output, extensions }),
  });
  const jobsRegistration = views.register({
    id: "jobs",
    title: { key: "view.jobs.title" },
    icon: "$(jobs)",
    location: "panel",
    source: "core",
    render: () => createComponent(JobsView, { store: jobs, extensions, port }),
  });
  const problemsRegistration = views.register({
    id: "problems",
    title: { key: "view.problems.title" },
    icon: "$(problems)",
    location: "panel",
    source: "core",
    render: () =>
      createComponent(ProblemsView, {
        store: problems,
        extensions,
        port,
        onOpenOutput: openOutput,
        onOpenExtension: options.onOpenExtension,
        onChooseTrust: options.onChooseTrust,
      }),
  });
  return {
    jobs,
    problems,
    output,
    blocked,
    dispose() {
      offClosed?.();
      blocked?.dispose();
      shell.dispose();
      problemsRegistration.dispose();
      jobsRegistration.dispose();
      outputRegistration.dispose();
      watch.dispose();
      offStatus();
      problems.dispose();
      output.dispose();
      jobs.dispose();
    },
  };
}

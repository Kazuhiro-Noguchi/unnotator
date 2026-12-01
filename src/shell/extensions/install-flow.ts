// 拡張機能の導入の流れ（011 data-model.md の 3.2）。
// `idle → picking → inspecting → reviewing → installing → done | failed`。
// 画面は、この状態だけを見て描く。`reviewing` で閉じる・キャンセルしたら、何も導入しない。
// 導入は、宣言された権限（更新のときは増えた権限）を許可することを含む（権限ごとの許可 / 拒否は聞かない）。
// 導入に成功したあと、それらの権限の `consent` を呼ぶ。許可を外したいときは、導入のあとに、詳細のダイアログで外す。
// 発行元が未知（記録に無い・書かれていない）なら、発行元の確認も要る。これは権限の同意の代わりにならない（R4）。

import { type Accessor, createSignal } from "solid-js";
import {
  type ExtensionsPort,
  type InstallFailureDetail,
  type PackageSummary,
  type PermissionInfo,
  parseInstallFailure,
} from "./port";

/** 失敗の分類（`code`）と詳細。文言は画面が i18n で決める。 */
export type InstallFailure = { code: string; detail: InstallFailureDetail };

export type InstallState =
  | { phase: "idle" }
  | { phase: "picking" }
  | { phase: "inspecting"; path: string }
  | {
      phase: "reviewing";
      path: string;
      summary: PackageSummary;
      /** 導入で許可する権限（強い権限が先頭）。更新のときは増えたものだけ。 */
      permissions: PermissionInfo[];
      /** 発行元が未知で、確認が要る（`publisher_known` が偽）。 */
      needsPublisherConfirmation: boolean;
      /** 利用者が、発行元の確認にチェックしたか。 */
      publisherConfirmed: boolean;
    }
  | { phase: "installing"; path: string; summary: PackageSummary }
  | { phase: "done"; id: string; version: string; name: string }
  | { phase: "failed"; failure: InstallFailure };

export type InstallResult = {
  id: string;
  version: string;
  /** 同じ版が導入済みで、何も変えなかった。 */
  alreadyInstalled: boolean;
};

export type InstallFlowOptions = {
  port: ExtensionsPort;
  /** `.unnoplugin` を選ぶ。キャンセルは null。 */
  pick: () => Promise<string | null>;
  language?: () => string | null;
  /** 導入が終わった（同じ版が導入済みのときも）。 */
  onDone?: (result: InstallResult) => void;
  onFailed?: (failure: InstallFailure) => void;
};

export type InstallFlow = {
  state: Accessor<InstallState>;
  /** ファイルを選び、検査して、確認の画面まで進める。 */
  start(): Promise<void>;
  /** 発行元の確認のチェック。権限の選択の代わりにならない。 */
  confirmPublisher(confirmed: boolean): void;
  /** 導入できるか。発行元の確認が要るなら済んでいるとき（`reviewing` のときだけ真になりうる）。 */
  canInstall(): boolean;
  confirm(): Promise<void>;
  /** 閉じる・キャンセル。何も導入しない。 */
  cancel(): void;
};

const RISK_ORDER = { code: 0, network: 1, normal: 2 } as const;

function failureOf(error: unknown): InstallFailure {
  const code =
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : "unknown";
  const message =
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string"
      ? error.message
      : String(error);
  return { code, detail: parseInstallFailure(message) };
}

/** 導入で許可する権限。更新のときは、増えたものだけ。強い権限を先頭にする（同じ強さでは宣言の順）。 */
function permissionsToGrant(summary: PackageSummary): PermissionInfo[] {
  const asked =
    summary.installed_versions.length === 0
      ? summary.permissions
      : summary.permissions.filter((p) =>
          summary.new_permissions.includes(p.permission),
        );
  return asked
    .map((p, index) => ({ p, index }))
    .sort(
      (a, b) =>
        RISK_ORDER[a.p.risk] - RISK_ORDER[b.p.risk] || a.index - b.index,
    )
    .map(({ p }) => p);
}

export function createInstallFlow(options: InstallFlowOptions): InstallFlow {
  const { port } = options;
  const [state, setState] = createSignal<InstallState>({ phase: "idle" });
  /** キャンセル後に、遅れて届いた結果で状態を戻さないための世代。 */
  let generation = 0;

  function fail(error: unknown): void {
    const failure = failureOf(error);
    setState({ phase: "failed", failure });
    options.onFailed?.(failure);
  }

  function alreadyInstalled(id: string, version: string): void {
    setState({ phase: "idle" });
    options.onDone?.({ id, version, alreadyInstalled: true });
  }

  async function start(): Promise<void> {
    if (state().phase !== "idle") return;
    const mine = ++generation;
    setState({ phase: "picking" });
    let path: string | null;
    try {
      path = await options.pick();
    } catch (error) {
      if (mine === generation) fail(error);
      return;
    }
    if (mine !== generation) return;
    if (path === null) {
      setState({ phase: "idle" });
      return;
    }
    setState({ phase: "inspecting", path });
    let summary: PackageSummary;
    try {
      summary = await port.inspect(path, options.language?.() ?? null);
    } catch (error) {
      if (mine === generation) fail(error);
      return;
    }
    if (mine !== generation) return;
    if (summary.already_installed) {
      alreadyInstalled(summary.id, summary.version);
      return;
    }
    setState({
      phase: "reviewing",
      path,
      summary,
      permissions: permissionsToGrant(summary),
      needsPublisherConfirmation: !summary.publisher_known,
      publisherConfirmed: false,
    });
  }

  function confirmPublisher(confirmed: boolean): void {
    const current = state();
    if (current.phase !== "reviewing" || !current.needsPublisherConfirmation) {
      return;
    }
    setState({ ...current, publisherConfirmed: confirmed });
  }

  function canInstall(): boolean {
    const current = state();
    return (
      current.phase === "reviewing" &&
      (!current.needsPublisherConfirmation || current.publisherConfirmed)
    );
  }

  async function confirm(): Promise<void> {
    const current = state();
    if (current.phase !== "reviewing" || !canInstall()) return;
    const mine = ++generation;
    const { path, summary, permissions, publisherConfirmed } = current;
    setState({ phase: "installing", path, summary });
    try {
      // 発行元の確認（チェック）の結果を渡す。未知の発行元を確認なしで導入しようとすると、Rust が拒む。
      const outcome = await port.install(
        path,
        summary.declaration_digest,
        publisherConfirmed,
      );
      if (outcome.already_installed) {
        alreadyInstalled(outcome.id, outcome.version);
        return;
      }
      // 導入で、宣言された権限（更新のときは増えた権限）を許可する。
      const granted = permissions.map((p) => p.permission);
      if (granted.length > 0) await port.consent(outcome.id, granted);
      if (mine !== generation) return;
      setState({
        phase: "done",
        id: outcome.id,
        version: outcome.version,
        name: summary.display_name ?? outcome.id,
      });
      options.onDone?.({
        id: outcome.id,
        version: outcome.version,
        alreadyInstalled: false,
      });
    } catch (error) {
      fail(error);
    }
  }

  function cancel(): void {
    const { phase } = state();
    // 導入の実行中は、止められない（途中で閉じても、結果は通知で知らせる）。
    if (phase === "installing") return;
    generation++;
    setState({ phase: "idle" });
  }

  return {
    state,
    start,
    confirmPublisher,
    canInstall,
    confirm,
    cancel,
  };
}

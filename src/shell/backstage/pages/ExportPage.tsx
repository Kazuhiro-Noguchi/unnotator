// 書き出しのタブ（T030。contracts/ui-behavior.md の 2・5）: 形式の一覧 → 共通の設定 → 実行ボタン → 結果。
// 拡張機能の文字（形式名・拡張機能名・失敗の理由）は、テキストとしてだけ出す（HTML として解釈しない）。
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  onCleanup,
  Show,
} from "solid-js";
import { format } from "../../../i18n";
import { sanitizeText } from "../../sanitize-text";
import { useT } from "../../solid";
import {
  CommonOptions,
  type CommonValue,
  commonProblem,
  initialCommonValue,
  type LabelChoice,
  type PickLocation,
  toScope,
} from "../../transfer/common-options";
import OptionsForm from "../../transfer/options-form/OptionsForm";
import { createOptionsState } from "../../transfer/options-form/options-state";
import type { PorterEntry, PorterList } from "../../transfer/porters";
import type {
  Preflight,
  PreflightState,
  TypeWarning,
} from "../../transfer/preflight";
import { type ReportContext, summarizeReport } from "../../transfer/report";
import type { RunReport, TransferRunner } from "../../transfer/runner";
import type { SavedOptions } from "../../transfer/saved-options";
import RunView from "../RunView";

export interface ExportPageDeps {
  porters: Pick<PorterList, "entries" | "subscribe">;
  runner: Pick<
    TransferRunner,
    "startExport" | "cancel" | "current" | "isActive" | "subscribe"
  >;
  /** アセットツリーで選んでいるアセットの ID。 */
  selectedAssetIds(): readonly string[];
  /** 対象にできるラベル。 */
  labels(): readonly LabelChoice[];
  pickLocation: PickLocation;
  /** 形式ごとの前回の設定値（`ui.porterOptions`）。無ければ、覚えない。 */
  savedOptions?: Pick<SavedOptions, "load" | "save"> | undefined;
  /** 上書きの確認（承諾なら true）。 */
  confirm(message: string): Promise<boolean>;
  /** サイドバーの拡張機能を開く（形式が 0 件のときの導線）。 */
  openExtensions(): void;
  /**
   * 書き出されない種別の警告（US5。FR-035〜FR-037）。無ければ、警告を出さず、確認もしない。
   * 画面の帯は `state` と `subscribe`、実行前の確認は `check`（その場で数え直す）を使う。
   */
  preflight?: Pick<
    Preflight,
    "state" | "subscribe" | "update" | "clear" | "check"
  >;
  /** 結果を、通知・「問題」・「出力」へ出す。 */
  onReport(report: RunReport, context: ReportContext): void;
}

export default function ExportPage(props: { deps: ExportPageDeps }) {
  const t = useT();
  const { deps } = props;

  const [entries, setEntries] = createSignal(deps.porters.entries());
  onCleanup(deps.porters.subscribe(() => setEntries(deps.porters.entries())));
  const [active, setActive] = createSignal(deps.runner.isActive());
  onCleanup(
    deps.runner.subscribe(() => {
      setActive(deps.runner.isActive());
    }),
  );

  const exporters = createMemo(() =>
    entries().filter((entry) => entry.kind === "export"),
  );
  const [selectedKey, setSelectedKey] = createSignal<string | null>(null);
  const selected = createMemo((): PorterEntry | undefined =>
    exporters().find((entry) => entry.key === selectedKey()),
  );
  const [value, setValue] = createSignal<CommonValue>(initialCommonValue());
  const [result, setResult] = createSignal<{
    report: RunReport;
    context: ReportContext;
  } | null>(null);

  const options = createOptionsState(selected, deps.savedOptions);
  const selectedCount = () => deps.selectedAssetIds().length;
  const problem = createMemo(() => {
    if (active()) return "transfer.reason.running" as const;
    return commonProblem(value(), selectedCount()) ?? options.problem();
  });

  // 書き出されない種別の警告。対象・ラベル・形式が変わったときだけ、数え直しを頼む（出力先の入力では頼まない）。
  const preflight = deps.preflight;
  const [warning, setWarning] = createSignal<PreflightState>(
    preflight?.state() ?? { status: "idle" },
  );
  if (preflight !== undefined) {
    onCleanup(preflight.subscribe(() => setWarning(preflight.state())));
    onCleanup(() => preflight.clear());
    const scopeKey = createMemo(() => {
      const porter = selected();
      if (porter === undefined) return null;
      const v = value();
      // 対象が決まらない入力（選択中なのに 0 件・ラベルを選んでいない）は、数えない。
      if (v.assets === "selected" && selectedCount() === 0) return null;
      if (v.labelMode === "chosen" && v.labelIds.length === 0) return null;
      return JSON.stringify([porter.key, toScope(v, deps.selectedAssetIds())]);
    });
    createEffect(() => {
      const porter = selected();
      if (scopeKey() === null || porter === undefined) {
        preflight.clear();
        return;
      }
      preflight.update(
        toScope(value(), deps.selectedAssetIds()),
        porter.annotationTypes,
      );
    });
  }

  const warningList = (warnings: readonly TypeWarning[]) =>
    warnings
      .map((w) =>
        format(t("transfer.warning.item"), {
          type: sanitizeText(w.type, 80),
          count: w.count,
        }),
      )
      .join(" / ");

  const readyWarnings = (): readonly TypeWarning[] => {
    const state = warning();
    return state.status === "ready" ? state.warnings : [];
  };

  const reasonText = () => {
    const key = problem();
    return key === null ? undefined : t(key);
  };

  async function execute(): Promise<void> {
    const porter = selected();
    if (porter === undefined || problem() !== null) return;
    await options.ready();
    // 実行の直前にも、同じ検査を通す。通った値だけを拡張機能へ渡す。
    const checked = options.commit();
    if (!checked.ok) return;
    const context: ReportContext = {
      kind: "export",
      porterTitle: porter.title,
      extId: porter.extId,
    };
    const request = {
      porter: {
        key: porter.key,
        extId: porter.extId,
        title: porter.title,
        output: porter.output,
      },
      scope: toScope(value(), deps.selectedAssetIds()),
      location: value().location.trim(),
      options: checked.value,
      overwriteConfirmed: false,
    };
    setResult(null);
    if (preflight !== undefined) {
      // 実行の時点で数え直す（帯が「確認中」でも、古くても、漏らさない）。
      let message: string | null = null;
      try {
        const warnings = await preflight.check(
          request.scope,
          porter.annotationTypes,
        );
        if (warnings.length > 0) {
          message = format(t("transfer.warning.confirm"), {
            list: warningList(warnings),
          });
        }
      } catch {
        message = t("transfer.warning.unknown");
      }
      if (message !== null && !(await deps.confirm(message))) return;
    }
    try {
      let report = await deps.runner.startExport(request);
      if (report.failure?.code === "exists") {
        // 既存のファイル・空でないフォルダ（FR-011）。承諾したときだけ、上書きの確認済みで実行し直す。
        const ok = await deps.confirm(
          format(t("transfer.confirm.overwrite"), {
            location: request.location,
          }),
        );
        if (!ok) return;
        report = await deps.runner.startExport({
          ...request,
          overwriteConfirmed: true,
        });
      }
      setResult({ report, context });
      deps.onReport(report, context);
    } catch (error) {
      // 同時に 1 つ（busy）は、ボタンが無効なので、競合したときだけ。何もしない。
      if ((error as { code?: unknown })?.code === "busy") return;
      const failed: RunReport = {
        outcome: "failed",
        count: 0,
        skipped: [],
        failure: {
          code: "failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
      setResult({ report: failed, context });
      deps.onReport(failed, context);
    }
  }

  const summary = () => {
    const current = result();
    return current === null
      ? null
      : summarizeReport(current.report, current.context);
  };

  return (
    <div class="transfer-page">
      <Show
        when={exporters().length > 0}
        fallback={
          <div class="transfer-empty">
            <p>{t("backstage.export.guide")}</p>
            <button
              type="button"
              class="button transfer-open-extensions"
              onClick={() => deps.openExtensions()}
            >
              {t("transfer.openExtensions")}
            </button>
          </div>
        }
      >
        <h3>{t("transfer.export.formats")}</h3>
        <div class="transfer-porters">
          <For each={exporters()}>
            {(entry) => (
              <button
                type="button"
                class="backstage-entry transfer-porter"
                aria-pressed={selectedKey() === entry.key}
                disabled={!entry.usable.ok || active()}
                title={entry.usable.ok ? undefined : entry.usable.reason}
                onClick={() => {
                  setSelectedKey(entry.key);
                  setResult(null);
                }}
              >
                <span class="transfer-porter-title">{entry.title}</span>
                <span class="transfer-porter-ext">{entry.extName}</span>
              </button>
            )}
          </For>
        </div>

        {/* 形式を選んでいなくても出す（閉じて開き直したダイアログでも、実行中の表示が見える） */}
        <RunView runner={deps.runner} />

        <Show when={selected()} keyed>
          {(porter) => (
            <>
              <CommonOptions
                porter={porter}
                value={value()}
                onChange={setValue}
                selectedCount={selectedCount()}
                labels={deps.labels()}
                pickLocation={deps.pickLocation}
                disabled={active()}
              />
              <Show when={porter.optionsSchema !== null}>
                <h4>{t("transfer.options.title")}</h4>
                <OptionsForm
                  schema={porter.optionsSchema ?? {}}
                  value={options.value()}
                  onChange={options.setValue}
                  disabled={active()}
                />
              </Show>
              <Show when={warning().status === "counting"}>
                <p class="transfer-warning-counting">
                  {t("transfer.warning.counting")}
                </p>
              </Show>
              <Show when={warning().status === "error"}>
                <p class="transfer-warning-error">
                  {t("transfer.warning.error")}
                </p>
              </Show>
              <Show when={readyWarnings().length > 0}>
                <div class="transfer-warning" role="status">
                  <p>{t("transfer.warning.title")}</p>
                  <ul>
                    <For each={readyWarnings()}>
                      {(w) => (
                        <li>
                          {format(t("transfer.warning.item"), {
                            type: sanitizeText(w.type, 80),
                            count: w.count,
                          })}
                        </li>
                      )}
                    </For>
                  </ul>
                </div>
              </Show>
              <div class="transfer-actions">
                <button
                  type="button"
                  class="button primary transfer-run"
                  disabled={problem() !== null}
                  title={reasonText()}
                  onClick={() => void execute()}
                >
                  {t("transfer.export.run")}
                </button>
                <Show when={problem()}>
                  {(key) => <p class="transfer-run-reason">{t(key())}</p>}
                </Show>
              </div>
            </>
          )}
        </Show>

        <Show when={summary()} keyed>
          {(current) => (
            <div
              class={`transfer-result ${result()?.report.outcome === "done" ? "done" : "failed"}`}
              role="status"
            >
              <p>{current.text}</p>
              <Show when={result()?.report.outcome === "failed"}>
                <p>{t("transfer.result.unchanged")}</p>
              </Show>
              <Show when={current.skipped.length > 0}>
                <ul>
                  <For each={current.skipped}>{(line) => <li>{line}</li>}</For>
                </ul>
              </Show>
            </div>
          )}
        </Show>
      </Show>
    </div>
  );
}

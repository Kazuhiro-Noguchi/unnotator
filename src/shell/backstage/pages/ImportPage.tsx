// 取り込みのタブ（T045。contracts/ui-behavior.md の 3・5）: 形式の一覧 → 入力元（ファイル / フォルダ）→ 実行ボタン → 結果。
// 拡張機能の文字（形式名・拡張機能名・失敗の理由）は、テキストとしてだけ出す（HTML として解釈しない）。
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { format } from "../../../i18n";
import { useT } from "../../solid";
import type { PickLocation } from "../../transfer/common-options";
import OptionsForm from "../../transfer/options-form/OptionsForm";
import { createOptionsState } from "../../transfer/options-form/options-state";
import type { PorterEntry, PorterList } from "../../transfer/porters";
import { type ReportContext, summarizeReport } from "../../transfer/report";
import type { RunReport, TransferRunner } from "../../transfer/runner";
import type { SavedOptions } from "../../transfer/saved-options";
import TransferColumns, { firstUsable } from "./TransferColumns";

export interface ImportPageDeps {
  porters: Pick<PorterList, "entries" | "subscribe">;
  runner: Pick<
    TransferRunner,
    "startImport" | "cancel" | "current" | "isActive" | "subscribe"
  >;
  /** 入力元を選ぶ（OS のダイアログ。ファイルは拡張子の候補つき）。 */
  pickLocation: PickLocation;
  /** 形式ごとの前回の設定値（`ui.porterOptions`）。無ければ、覚えない。 */
  savedOptions?: Pick<SavedOptions, "load" | "save"> | undefined;
  /** サイドバーの拡張機能を開く（形式が 0 件のときの導線）。 */
  openExtensions(): void;
  /** 結果を、通知・「問題」・「出力」へ出す。 */
  onReport(report: RunReport, context: ReportContext): void;
}

/** 取り込みの種類: アノテーション（作業場に溜めて、1 回で確定）か、アセットの追加（拡張機能が変換して、プロジェクトのフォルダへ書く）。 */
export type ImportTarget = "annotations" | "assets";

export default function ImportPage(props: {
  deps: ImportPageDeps;
  target?: ImportTarget | undefined;
}) {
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

  const mode = (): ImportTarget => props.target ?? "annotations";
  const importers = createMemo(() =>
    entries().filter(
      (entry) => entry.kind === "import" && entry.target === mode(),
    ),
  );
  const [dest, setDest] = createSignal("");
  const [conflict, setConflict] = createSignal<"rename" | "skip">("rename");
  const [selectedKey, setSelectedKey] = createSignal<string | null>(null);
  const selected = createMemo((): PorterEntry | undefined => {
    const chosen = importers().find((entry) => entry.key === selectedKey());
    return chosen?.usable.ok ? chosen : firstUsable(importers());
  });
  const [location, setLocation] = createSignal("");
  const [picking, setPicking] = createSignal(false);
  const [result, setResult] = createSignal<{
    report: RunReport;
    context: ReportContext;
  } | null>(null);

  const options = createOptionsState(selected, deps.savedOptions);
  const problem = createMemo(() => {
    if (active()) return "transfer.reason.running" as const;
    if (location().trim() === "") return "transfer.reason.noSource" as const;
    return options.problem();
  });
  const reasonText = () => {
    const key = problem();
    return key === null ? undefined : t(key);
  };

  async function browse(porter: PorterEntry): Promise<void> {
    setPicking(true);
    try {
      const folder = porter.output === "folder";
      const picked = await deps.pickLocation({
        kind: folder ? "folder" : "file",
        title: t(
          folder ? "transfer.source.pickFolder" : "transfer.source.pickFile",
        ),
        extensions: porter.fileExtensions,
      });
      if (picked !== null) setLocation(picked);
    } finally {
      setPicking(false);
    }
  }

  async function execute(): Promise<void> {
    const porter = selected();
    if (porter === undefined || problem() !== null) return;
    await options.ready();
    // 実行の直前にも、同じ検査を通す。通った値だけを拡張機能へ渡す。
    const checked = options.commit();
    if (!checked.ok) return;
    const context: ReportContext = {
      kind: "import",
      porterTitle: porter.title,
      extId: porter.extId,
    };
    setResult(null);
    let report: RunReport;
    try {
      report = await deps.runner.startImport({
        porter: {
          key: porter.key,
          extId: porter.extId,
          title: porter.title,
          input: porter.output,
          target: porter.target,
        },
        location: location().trim(),
        options: checked.value,
        ...(porter.target === "assets"
          ? { assets: { dest: dest().trim(), conflict: conflict() } }
          : {}),
      });
    } catch (error) {
      // 同時に 1 つ（busy）は、ボタンが無効なので、競合したときだけ。何もしない。
      if ((error as { code?: unknown })?.code === "busy") return;
      report = {
        outcome: "failed",
        count: 0,
        skipped: [],
        failure: {
          code: "failed",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
    setResult({ report, context });
    deps.onReport(report, context);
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
        when={importers().length > 0}
        fallback={
          <div class="transfer-empty">
            <p>
              {t(
                mode() === "assets"
                  ? "assetAdd.convert.guide"
                  : "backstage.import.guide",
              )}
            </p>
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
        <TransferColumns
          heading={t(
            mode() === "assets"
              ? "assetAdd.convert.formats"
              : "transfer.import.formats",
          )}
          entries={importers()}
          selected={selected()}
          disabled={active()}
          runner={deps.runner}
          footer={
            <Show when={selected()}>
              <div class="transfer-actions">
                <button
                  type="button"
                  class="button primary transfer-run"
                  disabled={problem() !== null}
                  title={reasonText()}
                  onClick={() => void execute()}
                >
                  {t("transfer.import.run")}
                </button>
                <Show when={problem()}>
                  {(key) => <p class="transfer-run-reason">{t(key())}</p>}
                </Show>
              </div>
            </Show>
          }
          onSelect={(entry) => {
            setSelectedKey(entry.key);
            setLocation("");
            setResult(null);
          }}
        >
          <Show when={selected()} keyed>
            {(porter) => (
              <>
                <p class="transfer-notice">
                  {t(
                    porter.target === "assets"
                      ? "assetAdd.convert.notice"
                      : "transfer.import.notice",
                  )}
                </p>
                <div class="field">
                  <label for="transfer-location">
                    {t(
                      porter.output === "folder"
                        ? "transfer.source.folder"
                        : "transfer.source.file",
                    )}
                  </label>
                  <div class="transfer-location-row">
                    <input
                      id="transfer-location"
                      class="palette-input transfer-location"
                      type="text"
                      value={location()}
                      disabled={active()}
                      onInput={(event) =>
                        setLocation(event.currentTarget.value)
                      }
                    />
                    <button
                      type="button"
                      class="button transfer-browse"
                      disabled={active() || picking()}
                      onClick={() => void browse(porter)}
                    >
                      {t("transfer.location.browse")}
                    </button>
                  </div>
                  <Show
                    when={
                      porter.output === "file" &&
                      porter.fileExtensions.length > 0
                    }
                  >
                    <p class="transfer-extensions">
                      {format(t("transfer.source.extensions"), {
                        list: porter.fileExtensions.join(" "),
                      })}
                    </p>
                  </Show>
                </div>
                <Show when={porter.target === "assets"}>
                  <div class="field">
                    <label for="import-assets-dest">{t("assetAdd.dest")}</label>
                    <input
                      id="import-assets-dest"
                      class="palette-input import-assets-dest"
                      type="text"
                      value={dest()}
                      placeholder={t("assetAdd.dest.placeholder")}
                      disabled={active()}
                      onInput={(event) => setDest(event.currentTarget.value)}
                    />
                  </div>
                  <fieldset class="asset-add-conflict" disabled={active()}>
                    <legend>{t("assetAdd.conflict.title")}</legend>
                    <For each={["rename", "skip"] as const}>
                      {(c) => (
                        <label class="asset-add-conflict-option">
                          <input
                            type="radio"
                            name="import-assets-conflict"
                            value={c}
                            checked={conflict() === c}
                            onChange={() => setConflict(c)}
                          />
                          {t(`assetAdd.conflict.${c}`)}
                        </label>
                      )}
                    </For>
                  </fieldset>
                </Show>
                <Show when={porter.optionsSchema !== null}>
                  <h4>{t("transfer.options.title")}</h4>
                  <OptionsForm
                    schema={porter.optionsSchema ?? {}}
                    value={options.value()}
                    onChange={options.setValue}
                    disabled={active()}
                  />
                </Show>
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
                <Show when={result()?.report.outcome !== "done"}>
                  <p>{t("transfer.result.unchanged")}</p>
                </Show>
                <Show when={current.skipped.length > 0}>
                  <ul>
                    <For each={current.skipped}>
                      {(line) => <li>{line}</li>}
                    </For>
                  </ul>
                </Show>
                <Show when={result()?.report.assets}>
                  {(assets) => (
                    <p>
                      {format(t("assetAdd.result"), {
                        added: String(assets().added),
                        existing: String(assets().existing),
                        renamed: String(assets().renamed),
                        skipped: String(assets().skipped),
                        overwritten: String(assets().overwritten),
                        rejected: String(assets().rejected.length),
                      })}
                    </p>
                  )}
                </Show>
                <Show
                  when={
                    result()?.report.outcome === "done" &&
                    result()?.context.kind === "import" &&
                    mode() === "annotations"
                  }
                >
                  <p class="transfer-undo-hint">
                    {t("transfer.import.undoHint")}
                  </p>
                </Show>
              </div>
            )}
          </Show>
        </TransferColumns>
      </Show>
    </div>
  );
}

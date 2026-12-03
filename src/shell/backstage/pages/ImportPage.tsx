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

export default function ImportPage(props: { deps: ImportPageDeps }) {
  const t = useT();
  const { deps } = props;

  const [entries, setEntries] = createSignal(deps.porters.entries());
  onCleanup(deps.porters.subscribe(() => setEntries(deps.porters.entries())));
  const [active, setActive] = createSignal(deps.runner.isActive());
  const [run, setRun] = createSignal(deps.runner.current());
  onCleanup(
    deps.runner.subscribe(() => {
      setActive(deps.runner.isActive());
      setRun(deps.runner.current());
    }),
  );

  const importers = createMemo(() =>
    entries().filter((entry) => entry.kind === "import"),
  );
  const [selectedKey, setSelectedKey] = createSignal<string | null>(null);
  const selected = createMemo((): PorterEntry | undefined =>
    importers().find((entry) => entry.key === selectedKey()),
  );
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
        },
        location: location().trim(),
        options: checked.value,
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
            <p>{t("backstage.import.guide")}</p>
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
        <h3>{t("transfer.import.formats")}</h3>
        <div class="transfer-porters">
          <For each={importers()}>
            {(entry) => (
              <button
                type="button"
                class="backstage-entry transfer-porter"
                aria-pressed={selectedKey() === entry.key}
                disabled={!entry.usable.ok || active()}
                title={entry.usable.ok ? undefined : entry.usable.reason}
                onClick={() => {
                  setSelectedKey(entry.key);
                  setLocation("");
                  setResult(null);
                }}
              >
                <span class="transfer-porter-title">{entry.title}</span>
                <span class="transfer-porter-ext">{entry.extName}</span>
              </button>
            )}
          </For>
        </div>

        <Show when={selected()} keyed>
          {(porter) => (
            <>
              <p class="transfer-notice">{t("transfer.import.notice")}</p>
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
                    onInput={(event) => setLocation(event.currentTarget.value)}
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
                    porter.output === "file" && porter.fileExtensions.length > 0
                  }
                >
                  <p class="transfer-extensions">
                    {format(t("transfer.source.extensions"), {
                      list: porter.fileExtensions.join(" "),
                    })}
                  </p>
                </Show>
              </div>
              <Show when={porter.optionsSchema !== null}>
                <h4>{t("transfer.options.title")}</h4>
                <OptionsForm
                  schema={porter.optionsSchema ?? {}}
                  value={options.value()}
                  onChange={options.setValue}
                  disabled={active()}
                />
              </Show>
              <Show when={active()}>
                <div class="transfer-progress" role="status">
                  <Show
                    when={run()?.fraction ?? null}
                    fallback={<progress max="1" />}
                  >
                    {(fraction) => <progress max="1" value={fraction()} />}
                  </Show>
                  <span class="transfer-progress-message">
                    {run()?.message ?? ""}
                  </span>
                  <button
                    type="button"
                    class="button transfer-cancel"
                    disabled={run()?.phase === "cancelling"}
                    onClick={() => void deps.runner.cancel()}
                  >
                    {t("transfer.cancel")}
                  </button>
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
                  {t("transfer.import.run")}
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
              <Show when={result()?.report.outcome !== "done"}>
                <p>{t("transfer.result.unchanged")}</p>
              </Show>
              <Show when={current.skipped.length > 0}>
                <ul>
                  <For each={current.skipped}>{(line) => <li>{line}</li>}</For>
                </ul>
              </Show>
              <Show when={result()?.report.outcome === "done"}>
                <p class="transfer-undo-hint">
                  {t("transfer.import.undoHint")}
                </p>
              </Show>
            </div>
          )}
        </Show>
      </Show>
    </div>
  );
}

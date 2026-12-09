// アセットの追加（本体の機能）: 外部のファイル・フォルダを、プロジェクトのフォルダへコピーする。
// 選ぶ → 下見（件数）→ 同じ名前で中身が違うときの扱い → 実行 → 結果。
// 上書きは、既存のアノテーション・関係・グループが残らなくなる（同じアセットの ID に別の中身が付く）ので、件数を示して確認を取る。元に戻せない。
// パスは文字列のデータとしてだけ扱う（最終の検査は Rust）。
import { createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { format } from "../../../i18n";
import { useT } from "../../solid";
import {
  type AddConflict,
  type AssetAddDone,
  type AssetAddPlan,
  type AssetAddPort,
  type AssetAddProgress,
  parseTransferFailure,
} from "../../transfer/port";

export interface AssetAddDeps {
  port: AssetAddPort;
  /** コピーするファイルを選ぶ（複数）。キャンセルは null。 */
  pickFiles(): Promise<string[] | null>;
  /** コピーするフォルダを選ぶ。キャンセルは null。 */
  pickFolder(): Promise<string | null>;
  /** 終わったあとの通知。 */
  onDone(done: AssetAddDone): void;
}

export type { AssetAddPlan };

const CONFLICTS: readonly AddConflict[] = ["rename", "skip", "overwrite"];

function failureText(error: unknown, fallback: string): string {
  const message = (error as { message?: unknown } | null)?.message;
  if (typeof message !== "string") return fallback;
  const parsed = parseTransferFailure(message);
  return parsed.reason === undefined
    ? parsed.message
    : `${parsed.message} (${parsed.reason})`;
}

export default function AssetAddPage(props: { deps: AssetAddDeps }) {
  const t = useT();
  const { deps } = props;

  const [sources, setSources] = createSignal<string[]>([]);
  const [dest, setDest] = createSignal("");
  const [plan, setPlan] = createSignal<AssetAddPlan | null>(null);
  const [conflict, setConflict] = createSignal<AddConflict>("rename");
  const [confirmed, setConfirmed] = createSignal(false);
  const [running, setRunning] = createSignal(false);
  const [progress, setProgress] = createSignal<AssetAddProgress | null>(null);
  const [result, setResult] = createSignal<AssetAddDone | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  let sequence = 0;
  // 追加先を変えた直後の下見のやり直し。実行はこれを待つ。
  let replanning: Promise<void> | null = null;

  onCleanup(deps.port.onProgress((p) => setProgress(p)));

  const impact = createMemo(() => {
    const total = { annotations: 0, relations: 0, groups: 0 };
    for (const row of plan()?.impact ?? []) {
      total.annotations += row.annotations;
      total.relations += row.relations;
      total.groups += row.groups;
    }
    return total;
  });
  // 上書きの確認は、同じ名前で中身が違うものが実際にあるときだけ。追加先を変えて衝突が消えたら、前の選択は効かせない。
  const hasConflicts = () => (plan()?.conflicts ?? 0) > 0;
  const needsConfirm = () => conflict() === "overwrite" && hasConflicts();
  const effectiveConflict = (): AddConflict =>
    hasConflicts() ? conflict() : "rename";
  const problem = createMemo(() => {
    if (running()) return "assetAdd.reason.running" as const;
    if (sources().length === 0 || plan() === null) {
      return "assetAdd.reason.noSource" as const;
    }
    if (needsConfirm() && !confirmed()) {
      return "assetAdd.reason.confirm" as const;
    }
    return null;
  });

  // やり直しの間も、前の下見は消さない。消すと「実行」が一瞬だけ無効になり、
  // 追加先を入力した直後にボタンを押した操作（入力欄が外れる → change → やり直し）が失われる。
  async function refreshPlan(): Promise<void> {
    const mine = ++sequence;
    setError(null);
    if (sources().length === 0) {
      setPlan(null);
      return;
    }
    try {
      const next = await deps.port.plan(sources(), dest().trim());
      if (mine === sequence) setPlan(next);
    } catch (e) {
      if (mine === sequence) {
        setPlan(null);
        setError(failureText(e, t("assetAdd.error.plan")));
      }
    }
  }

  function replan(): void {
    const task = refreshPlan().finally(() => {
      if (replanning === task) replanning = null;
    });
    replanning = task;
  }

  async function pick(kind: "files" | "folder"): Promise<void> {
    const picked =
      kind === "files" ? await deps.pickFiles() : await deps.pickFolder();
    const list =
      picked === null ? [] : Array.isArray(picked) ? picked : [picked];
    if (list.length === 0) return;
    setSources(list);
    setResult(null);
    setConfirmed(false);
    setPlan(null);
    await refreshPlan();
  }

  function chooseConflict(next: AddConflict): void {
    setConflict(next);
    setConfirmed(false);
  }

  async function execute(): Promise<void> {
    if (problem() !== null) return;
    if (replanning !== null) {
      // 追加先を変えた直後。やり直した下見を待つ。新しく「同じ名前で中身が違う」ものが出たら、実行せずに選択肢を見せる。
      const before = plan()?.conflicts ?? 0;
      await replanning;
      if (problem() !== null || (plan()?.conflicts ?? 0) > before) return;
    }
    setError(null);
    setResult(null);
    setProgress(null);
    setRunning(true);
    try {
      const done = await deps.port.run(
        sources(),
        dest().trim(),
        effectiveConflict(),
        needsConfirm() && confirmed(),
      );
      setResult(done);
      setSources([]);
      setPlan(null);
      setConfirmed(false);
      deps.onDone(done);
    } catch (e) {
      setError(failureText(e, t("assetAdd.error.run")));
    } finally {
      setRunning(false);
    }
  }

  const conflictLabel = (c: AddConflict) => t(`assetAdd.conflict.${c}`);

  return (
    <div class="transfer-page asset-add">
      <p class="transfer-notice">{t("assetAdd.notice")}</p>

      <div class="field">
        <span>{t("assetAdd.source")}</span>
        <div class="transfer-location-row">
          <button
            type="button"
            class="button asset-add-pick-files"
            disabled={running()}
            onClick={() => void pick("files")}
          >
            {t("assetAdd.pickFiles")}
          </button>
          <button
            type="button"
            class="button asset-add-pick-folder"
            disabled={running()}
            onClick={() => void pick("folder")}
          >
            {t("assetAdd.pickFolder")}
          </button>
        </div>
        <Show when={sources().length > 0}>
          <p class="transfer-extensions asset-add-sources">
            {format(t("assetAdd.sources"), { count: String(sources().length) })}
            {": "}
            {sources().slice(0, 3).join(", ")}
            {sources().length > 3 ? " …" : ""}
          </p>
        </Show>
      </div>

      <div class="field">
        <label for="asset-add-dest">{t("assetAdd.dest")}</label>
        <input
          id="asset-add-dest"
          class="palette-input asset-add-dest"
          type="text"
          value={dest()}
          placeholder={t("assetAdd.dest.placeholder")}
          disabled={running()}
          onInput={(event) => setDest(event.currentTarget.value)}
          onChange={(event) => {
            setDest(event.currentTarget.value);
            replan();
          }}
        />
      </div>

      <Show when={error()}>
        {(text) => (
          <p class="transfer-result failed asset-add-error" role="alert">
            {text()}
          </p>
        )}
      </Show>

      <Show when={plan()} keyed>
        {(current) => (
          <div class="asset-add-summary" role="status">
            <p>
              {format(t("assetAdd.summary"), {
                files: String(current.files),
                new: String(current.new),
                existing: String(current.existing),
                conflicts: String(current.conflicts),
              })}
            </p>
            <Show when={current.links_ignored > 0}>
              <p>
                {format(t("assetAdd.links"), {
                  count: String(current.links_ignored),
                })}
              </p>
            </Show>
            <Show when={current.rejected.length > 0}>
              <div class="asset-add-rejected">
                <p>
                  {format(t("assetAdd.rejected"), {
                    count: String(current.rejected.length),
                  })}
                </p>
                <ul>
                  <For each={current.rejected.slice(0, 20)}>
                    {(item) => (
                      <li>
                        {item.path} ({item.reason})
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            </Show>
          </div>
        )}
      </Show>

      <Show when={(plan()?.conflicts ?? 0) > 0}>
        <fieldset class="asset-add-conflict" disabled={running()}>
          <legend>{t("assetAdd.conflict.title")}</legend>
          <For each={CONFLICTS}>
            {(c) => (
              <label class="asset-add-conflict-option">
                <input
                  type="radio"
                  name="asset-add-conflict"
                  value={c}
                  checked={conflict() === c}
                  onChange={() => chooseConflict(c)}
                />
                {conflictLabel(c)}
              </label>
            )}
          </For>
        </fieldset>
      </Show>

      <Show when={needsConfirm() && (plan()?.conflicts ?? 0) > 0}>
        <div
          class="transfer-result failed asset-add-overwrite-warning"
          role="alert"
        >
          <p>
            {format(t("assetAdd.overwrite.warning"), {
              conflicts: String(plan()?.conflicts ?? 0),
              annotations: String(impact().annotations),
              relations: String(impact().relations),
              groups: String(impact().groups),
            })}
          </p>
          <label>
            <input
              type="checkbox"
              class="asset-add-overwrite-confirm"
              checked={confirmed()}
              onChange={(event) => setConfirmed(event.currentTarget.checked)}
            />
            {t("assetAdd.overwrite.confirm")}
          </label>
        </div>
      </Show>

      <div class="transfer-actions">
        <button
          type="button"
          class="button primary asset-add-run"
          disabled={problem() !== null}
          title={
            problem() === null
              ? undefined
              : t(problem() ?? "assetAdd.reason.running")
          }
          onClick={() => void execute()}
        >
          {t("assetAdd.run")}
        </button>
        <Show when={running()}>
          <button
            type="button"
            class="button asset-add-cancel"
            onClick={() => void deps.port.cancel()}
          >
            {t("assetAdd.cancel")}
          </button>
        </Show>
        <Show when={running() && progress()}>
          {(p) => (
            <p class="asset-add-progress">
              {format(t("assetAdd.progress"), { files: String(p().filesDone) })}{" "}
              {p().current}
            </p>
          )}
        </Show>
      </div>

      <Show when={result()} keyed>
        {(done) => (
          <div class="transfer-result done asset-add-result" role="status">
            <p>
              {format(t("assetAdd.result"), {
                added: String(done.added),
                existing: String(done.existing),
                renamed: String(done.renamed),
                skipped: String(done.skipped),
                overwritten: String(done.overwritten),
                rejected: String(done.rejected.length),
              })}
            </p>
            <p class="transfer-undo-hint">{t("assetAdd.noUndo")}</p>
          </div>
        )}
      </Show>
    </div>
  );
}

// 実行中の表示（T062。contracts/ui-behavior.md の 5）: 形式名・進捗バー（割合 / 不定）・メッセージ・[キャンセル]。
// 書き出しのタブと取り込みのタブが、実行中に共通で出す。Backstage を閉じても実行は続く（実行は `TransferRunner` が持つ）。
// 拡張機能の文字（メッセージ）は、実行側で浄化済み。テキストとしてだけ出す。
import { createSignal, onCleanup, Show } from "solid-js";
import { useT } from "../solid";
import type { TransferRunner } from "../transfer/runner";

const ACTIVE_PHASES: ReadonlySet<string> = new Set([
  "preparing",
  "running",
  "finalizing",
  "cancelling",
]);

export interface RunViewProps {
  runner: Pick<TransferRunner, "current" | "isActive" | "subscribe" | "cancel">;
}

export default function RunView(props: RunViewProps) {
  const t = useT();
  // 進行中かどうかは、実行の段階で見る（終わった実行は出さない）。
  const read = () => ({
    active: ACTIVE_PHASES.has(props.runner.current()?.phase ?? "done"),
    run: props.runner.current(),
  });
  const [state, setState] = createSignal(read());
  onCleanup(props.runner.subscribe(() => setState(read())));
  const cancelling = () => state().run?.phase === "cancelling";

  return (
    <Show when={state().active ? state().run : null} keyed>
      {(run) => (
        <div class="transfer-progress" role="status" data-phase={run.phase}>
          <span class="transfer-progress-title">
            {run.request.porter.title}
          </span>
          <Show
            when={run.fraction !== null}
            fallback={<progress max="1" data-indeterminate="true" />}
          >
            <progress max="1" value={run.fraction ?? 0} />
          </Show>
          <span class="transfer-progress-message">{run.message ?? ""}</span>
          <button
            type="button"
            class="button transfer-cancel"
            disabled={cancelling()}
            title={cancelling() ? t("transfer.cancelling") : undefined}
            onClick={() => void props.runner.cancel()}
          >
            {cancelling() ? t("transfer.cancelling") : t("transfer.cancel")}
          </button>
        </div>
      )}
    </Show>
  );
}

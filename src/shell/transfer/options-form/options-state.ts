// 書き出し・取り込みのタブが、形式ごとの設定の値を扱うための共通の部品（T053）。
// 形式を選ぶと、前回の値（無ければ既定値）を入れる。実行の直前に、同じ検査（`checkOptions`）を通し、
// 通った値だけを `RunRequest.options` にする。`optionsSchema` が無い形式は、空の設定（欄も出さない）。
import { type Accessor, createEffect, createSignal, on } from "solid-js";
import type { MessageKey } from "../../../i18n";
import type { PorterEntry } from "../porters";
import type { SavedOptions } from "../saved-options";
import {
  analyzeSchema,
  applyDefaults,
  checkOptions,
  type OptionsCheck,
} from "./schema";

export type OptionsState = {
  value: Accessor<Record<string, unknown>>;
  setValue(next: Record<string, unknown>): void;
  /** 実行できない理由（無ければ `null`）。 */
  problem: Accessor<MessageKey | null>;
  /** 前回の値の読み込みを待つ。 */
  ready(): Promise<void>;
  /** 実行の直前の検査。通った値だけを渡す。通ったら、次回のために覚える。 */
  commit(): OptionsCheck;
};

export function createOptionsState(
  porter: Accessor<PorterEntry | undefined>,
  saved: Pick<SavedOptions, "load" | "save"> | undefined,
): OptionsState {
  const [value, setValue] = createSignal<Record<string, unknown>>({});
  let loading: Promise<void> = Promise.resolve();

  createEffect(
    on(
      () => porter()?.key,
      () => {
        const current = porter();
        const schema = current?.optionsSchema ?? null;
        if (current === undefined || schema === null) {
          setValue({});
          loading = Promise.resolve();
          return;
        }
        const analysis = analyzeSchema(schema);
        if (!analysis.ok) {
          setValue({});
          loading = Promise.resolve();
          return;
        }
        setValue(applyDefaults(analysis.fields, {}));
        if (saved === undefined) {
          loading = Promise.resolve();
          return;
        }
        const key = current.key;
        loading = saved.load(key, analysis.fields).then(
          (loaded) => {
            // 読み込み中に別の形式へ移っていたら、捨てる。
            if (porter()?.key === key) setValue(loaded);
          },
          () => {},
        );
      },
    ),
  );

  const check = (): OptionsCheck =>
    checkOptions(porter()?.optionsSchema ?? null, value());

  return {
    value,
    setValue,
    problem() {
      const result = check();
      if (result.ok) return null;
      return result.reason === "unsupported"
        ? "transfer.reason.optionsUnsupported"
        : "transfer.reason.optionsInvalid";
    },
    ready: () => loading,
    commit() {
      const result = check();
      const current = porter();
      if (result.ok && saved !== undefined && current?.optionsSchema) {
        void saved.save(current.key, result.value);
      }
      return result;
    },
  };
}

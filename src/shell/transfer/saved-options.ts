// 形式ごとの前回の設定値の保存（`ui.porterOptions`。利用者の設定。data-model.md の SavedPorterOptions、FR-018）。
// 形は `{ "<拡張機能 ID>/<porter ID>": { …値… } }`。全体 1 MiB 以下、porter は 500 件まで（古い順に捨てる）。
// 出力先・入力元のパスは覚えない（R6）。

import { format, t } from "../../i18n";
import {
  applyDefaults,
  type OptionField,
  validateField,
} from "./options-form/schema";

export const MAX_PORTERS = 500;
export const MAX_SAVED_BYTES = 1024 * 1024;
const SETTING = "ui.porterOptions";

export type SavedOptionsDeps = {
  /** 利用者の設定（`settingsPort`）。`src/ipc` は直接読まない。 */
  settings: {
    readUserLayer(): Promise<Record<string, unknown>>;
    write(key: string, value: unknown): Promise<void>;
  };
  notify(level: "info", text: string): void;
};

export type SavedOptions = {
  /** 前回の値（現在のスキーマに合わない項目は既定値に戻す）。失敗しても投げない。 */
  load(
    key: string,
    fields: readonly OptionField[],
  ): Promise<Record<string, unknown>>;
  /** 値を覚える。失敗しても投げない（実行を止めない）。 */
  save(key: string, value: Record<string, unknown>): Promise<void>;
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function parseAll(raw: unknown): Record<string, unknown> {
  return isRecord(raw) ? raw : {};
}

export function createSavedOptions(deps: SavedOptionsDeps): SavedOptions {
  let chain: Promise<void> = Promise.resolve();

  async function read(): Promise<Record<string, unknown>> {
    return parseAll((await deps.settings.readUserLayer())[SETTING]);
  }

  return {
    async load(key, fields) {
      let saved: Record<string, unknown> = {};
      try {
        const entry = (await read())[key];
        if (isRecord(entry)) saved = entry;
      } catch {
        return applyDefaults(fields, {});
      }
      const kept: Record<string, unknown> = {};
      let reset = false;
      for (const field of fields) {
        if (!Object.hasOwn(saved, field.key)) continue;
        if (validateField(field, saved[field.key]) === null) {
          kept[field.key] = saved[field.key];
        } else {
          reset = true;
        }
      }
      if (reset)
        deps.notify("info", format(t("transfer.options.partialReset"), {}));
      return applyDefaults(fields, kept);
    },

    save(key, value) {
      const run = async (): Promise<void> => {
        try {
          const all = await read();
          const entries = Object.entries(all).filter(([name]) => name !== key);
          entries.push([key, value]);
          const kept = entries.slice(-MAX_PORTERS);
          // 1 MiB 以下になるまで、古いものから捨てる。最新の 1 件だけでも超えるなら、保存しない。
          const size = (list: typeof kept) =>
            JSON.stringify(Object.fromEntries(list)).length;
          while (kept.length > 1 && size(kept) > MAX_SAVED_BYTES) kept.shift();
          if (size(kept) > MAX_SAVED_BYTES) return;
          await deps.settings.write(SETTING, Object.fromEntries(kept));
        } catch {
          // 覚えられなくても、実行はできる。
        }
      };
      chain = chain.then(run, run);
      return chain;
    },
  };
}

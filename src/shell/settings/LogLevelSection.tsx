// 設定の「詳細設定」ページの「ログ」の節。ログレベルの下限を選ぶ（出力パネルには置かない）。
import { For } from "solid-js";
import { LOG_LEVELS, type LogLevel, type LogLevelStore } from "../log-level";
import { fromStore, useT } from "../solid";
import type { AdvancedSection } from "./AdvancedPage";

export function createLogLevelSection(options: {
  store: Pick<LogLevelStore, "level" | "set">;
}): AdvancedSection {
  return {
    id: "log-level",
    render: () => {
      const t = useT();
      return (
        <section class="settings-section" data-section="log-level">
          <h4>{t("settings.advanced.log.title")}</h4>
          <label class="log-level-label">
            <span>{t("settings.advanced.log.level")}</span>
            <select
              aria-label={t("settings.advanced.log.level")}
              value={options.store.level()}
              onChange={(e) =>
                options.store.set(e.currentTarget.value as LogLevel)
              }
            >
              <For each={LOG_LEVELS}>
                {(level) => (
                  <option
                    value={level}
                    selected={options.store.level() === level}
                  >
                    {level}
                  </option>
                )}
              </For>
            </select>
          </label>
          <p class="settings-help">{t("settings.advanced.log.help")}</p>
        </section>
      );
    },
  };
}

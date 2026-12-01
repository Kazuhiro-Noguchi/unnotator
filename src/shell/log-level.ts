// ログレベル（VS Code の「ログレベルの設定」に当たる）。設定 `ui.logLevel` の値で、既定は `info`。
// 下限より低いレベルの行は、アプリ本体が出さず（拡張機能の計測など）、「出力」にも出さない。
import { type Accessor, createSignal } from "solid-js";

export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
export const DEFAULT_LOG_LEVEL: LogLevel = "info";

export function isLogLevel(value: unknown): value is LogLevel {
  return (
    typeof value === "string" &&
    (LOG_LEVELS as readonly string[]).includes(value)
  );
}

/** `level` の行を、下限 `threshold` で出してよいか。知らないレベルは `info` として扱う。 */
export function shouldLog(threshold: LogLevel, level: string): boolean {
  const rank = (l: string) => {
    const i = (LOG_LEVELS as readonly string[]).indexOf(l);
    return i < 0 ? LOG_LEVELS.indexOf("info") : i;
  };
  return rank(level) >= rank(threshold);
}

export interface LogLevelStore {
  level: Accessor<LogLevel>;
  /** 値を変える。`persist` が真なら、設定に保存する。 */
  set(level: LogLevel, persist?: boolean): void;
}

export function createLogLevelStore(options: {
  initial?: LogLevel;
  /** 利用者が変えたとき（設定への保存）。 */
  save?: (level: LogLevel) => void;
}): LogLevelStore {
  const [level, setLevel] = createSignal<LogLevel>(
    options.initial ?? DEFAULT_LOG_LEVEL,
  );
  return {
    level,
    set(next, persist = true) {
      if (next === level()) return;
      setLevel(next);
      if (persist) options.save?.(next);
    },
  };
}

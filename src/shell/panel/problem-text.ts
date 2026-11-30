// Python のワーカーの失敗の理由（コード）→ 日英の文言と取れる対処の表（research.md R9）。
// 010 は文言を持たず、コードと詳細だけを渡す。表に無いコードは、汎用の文言にして、詳細にコードを添える。
import type { MessageKey } from "../../i18n";

/** 問題の行から取れる対処。ボタンの処理は画面が `port` や渡された処理へ結ぶ。 */
export type ProblemAction =
  | "retry"
  | "stop"
  | "openOutput"
  | "chooseTrust"
  | "openExtension";

export const PYTHON_REASON_CODES = [
  "uv_not_found",
  "python_not_found",
  "python_too_old",
  "env_sync_failed",
  "env_sync_cancelled",
  "start_timeout",
  "protocol_mismatch",
  "crashed",
  "too_many_crashes",
  "bad_frame",
  "start_blocked",
] as const;

export type PythonReasonCode = (typeof PYTHON_REASON_CODES)[number];

export type ProblemText = {
  /** 受け取ったコード（内部の値。詳細にだけ出す）。 */
  code: string;
  /** 表にあるコードか。 */
  known: boolean;
  titleKey: MessageKey;
  bodyKey: MessageKey;
  actions: ProblemAction[];
};

type Entry = {
  titleKey: MessageKey;
  bodyKey: MessageKey;
  actions: ProblemAction[];
};

const TABLE: Record<PythonReasonCode, Entry> = {
  uv_not_found: {
    titleKey: "problems.python.uv_not_found.title",
    bodyKey: "problems.python.uv_not_found.body",
    actions: ["retry", "openOutput"],
  },
  python_not_found: {
    titleKey: "problems.python.python_not_found.title",
    bodyKey: "problems.python.python_not_found.body",
    actions: ["retry", "openOutput"],
  },
  python_too_old: {
    titleKey: "problems.python.python_too_old.title",
    bodyKey: "problems.python.python_too_old.body",
    actions: ["retry", "openOutput"],
  },
  env_sync_failed: {
    titleKey: "problems.python.env_sync_failed.title",
    bodyKey: "problems.python.env_sync_failed.body",
    actions: ["retry", "openOutput"],
  },
  env_sync_cancelled: {
    titleKey: "problems.python.env_sync_cancelled.title",
    bodyKey: "problems.python.env_sync_cancelled.body",
    actions: ["retry"],
  },
  start_timeout: {
    titleKey: "problems.python.start_timeout.title",
    bodyKey: "problems.python.start_timeout.body",
    actions: ["retry", "stop", "openOutput"],
  },
  protocol_mismatch: {
    titleKey: "problems.python.protocol_mismatch.title",
    bodyKey: "problems.python.protocol_mismatch.body",
    actions: ["retry", "openOutput"],
  },
  crashed: {
    titleKey: "problems.python.crashed.title",
    bodyKey: "problems.python.crashed.body",
    actions: ["retry", "stop", "openOutput"],
  },
  too_many_crashes: {
    titleKey: "problems.python.too_many_crashes.title",
    bodyKey: "problems.python.too_many_crashes.body",
    actions: ["retry", "openOutput"],
  },
  bad_frame: {
    titleKey: "problems.python.bad_frame.title",
    bodyKey: "problems.python.bad_frame.body",
    actions: ["retry", "stop", "openOutput"],
  },
  start_blocked: {
    titleKey: "problems.python.start_blocked.title",
    bodyKey: "problems.python.start_blocked.body",
    actions: ["chooseTrust"],
  },
};

const GENERIC: Entry = {
  titleKey: "problems.python.generic.title",
  bodyKey: "problems.python.generic.body",
  actions: ["retry", "openOutput"],
};

function isKnown(code: string): code is PythonReasonCode {
  return (PYTHON_REASON_CODES as readonly string[]).includes(code);
}

export function describePythonProblem(code: string): ProblemText {
  if (isKnown(code)) {
    const entry = TABLE[code];
    return { code, known: true, ...entry, actions: [...entry.actions] };
  }
  return { code, known: false, ...GENERIC, actions: [...GENERIC.actions] };
}

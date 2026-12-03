// 実行時の同意ダイアログに、権限の強さ（risk）を渡す。
// `python.spawn` は、枠で隔離できない強い権限（`code`）として見せる（憲章 V）。
// 強さの正本は Rust の `strong_permissions()`。ここは、`warning` しか届かない実行時の経路の補い。
import type { ConsentRequest } from "../shell/overlays/consent";

type Prompt = Omit<ConsentRequest, "resolve">;
type PromptInput = {
  extId: string;
  name: string;
  permissions: { permission: string; warning: boolean }[];
};

const CODE_PERMISSIONS: ReadonlySet<string> = new Set(["python.spawn"]);

export function withRisk(prompt: PromptInput): Prompt {
  return {
    ...prompt,
    permissions: prompt.permissions.map((item) => ({
      ...item,
      risk: CODE_PERMISSIONS.has(item.permission)
        ? "code"
        : item.warning
          ? "network"
          : "normal",
    })),
  };
}

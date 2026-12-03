// 画面のテスト用の部品（本番のコードからは使わない）。
import type { PackageSummary } from "./port";

export function summary(over: Partial<PackageSummary> = {}): PackageSummary {
  return {
    id: "acme.tool",
    version: "1.0.0",
    display_name: "Acme Tool",
    description: "説明",
    publisher: "Acme Inc.",
    publisher_known: true,
    permissions: [
      { permission: "project.read", risk: "normal", granted: false },
      { permission: "python.spawn", risk: "code", granted: false },
    ],
    installed_versions: [],
    already_installed: false,
    new_permissions: ["project.read", "python.spawn"],
    declaration_digest: "sha256:abc",
    ...over,
  };
}

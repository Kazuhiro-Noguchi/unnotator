// 信頼の選択を開くコマンド（ステータスバーの印から呼ぶ）。
import type { CommandRegistry } from "../commands/registry";
import type { Disposable } from "../types";
import { TRUST_CHOOSE_COMMAND } from "./status";
import type { TrustStore } from "./store";

export function declareTrustCommands(
  registry: Pick<CommandRegistry, "declare">,
): void {
  registry.declare({
    id: TRUST_CHOOSE_COMMAND,
    title: { key: "trust.command.choose" },
    source: "core",
  });
}

export function provideTrustCommands(
  registry: Pick<CommandRegistry, "provide">,
  store: Pick<TrustStore, "openChooser">,
): Disposable {
  return registry.provide(TRUST_CHOOSE_COMMAND, () => store.openChooser());
}

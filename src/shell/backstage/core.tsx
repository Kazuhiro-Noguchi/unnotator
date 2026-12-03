// コアが登録する Backstage のタブ（home・import・export）。

import { registerExportPage } from "./index";
import { GuidePage } from "./pages/GuidePage";
import HomePage from "./pages/HomePage";
import type { BackstageRegistry } from "./registry";

const SOURCE = "core";
const NEEDS_PROJECT = { key: "backstage.needsProject" } as const;

/** コアの 3 タブを登録する。すでに登録してあれば、何もしない。 */
export function registerCoreBackstage(registry: BackstageRegistry): void {
  if (registry.get("home") !== undefined) return;
  registry.register({
    id: "home",
    title: { key: "backstage.home" },
    icon: "$(home)",
    order: 0,
    page: () => <HomePage />,
    source: SOURCE,
  });
  registry.register({
    id: "import",
    title: { key: "backstage.import" },
    icon: "$(install)",
    order: 10,
    when: "projectOpen",
    reason: NEEDS_PROJECT,
    page: () => <GuidePage message="backstage.import.guide" />,
    source: SOURCE,
  });
  registerExportPage(registry, SOURCE);
}

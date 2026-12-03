// コアが登録する Backstage のタブ（home・import・export）。

import { registerExportPage, registerImportPage } from "./index";
import HomePage from "./pages/HomePage";
import type { BackstageRegistry } from "./registry";

const SOURCE = "core";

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
  registerImportPage(registry, SOURCE);
  registerExportPage(registry, SOURCE);
}

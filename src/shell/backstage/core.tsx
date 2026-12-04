// コアが登録する Backstage のタブ（new・open・save・saveAs・import・export）。

import { registerExportPage, registerImportPage } from "./index";
import { CommandPage, OpenPage } from "./pages/ProjectPages";
import type { BackstageRegistry } from "./registry";

const SOURCE = "core";

/** コアの 6 タブを登録する。すでに登録してあれば、何もしない。 */
export function registerCoreBackstage(registry: BackstageRegistry): void {
  if (registry.get("new") !== undefined) return;
  registry.register({
    id: "new",
    title: { key: "backstage.new" },
    icon: "$(new)",
    order: 0,
    page: () => (
      <CommandPage
        id="core.project.new"
        description="backstage.new.description"
      />
    ),
    source: SOURCE,
  });
  registry.register({
    id: "open",
    title: { key: "backstage.open" },
    icon: "$(open)",
    order: 1,
    page: () => <OpenPage />,
    source: SOURCE,
  });
  registry.register({
    id: "save",
    title: { key: "backstage.save" },
    icon: "$(save)",
    order: 2,
    when: "projectOpen",
    reason: { key: "backstage.needsProject" },
    page: () => (
      <CommandPage
        id="core.project.save"
        description="backstage.save.description"
      />
    ),
    source: SOURCE,
  });
  registry.register({
    id: "saveAs",
    title: { key: "backstage.saveAs" },
    icon: "$(duplicate)",
    order: 3,
    when: "projectOpen",
    reason: { key: "backstage.needsProject" },
    page: () => (
      <CommandPage
        id="core.project.saveAs"
        description="backstage.saveAs.description"
      />
    ),
    source: SOURCE,
  });
  registerImportPage(registry, SOURCE);
  registerExportPage(registry, SOURCE);
}

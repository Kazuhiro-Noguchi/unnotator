// コアが登録する Backstage の項目。new・open・save・saveAs は、押すとコマンドを実行する項目（ページを持たない）、
// import・export は、選ぶとページを出すタブ。

import { registerExportPage, registerImportPage } from "./index";
import type { BackstageRegistry } from "./registry";

const SOURCE = "core";

/** コアの 6 項目を登録する。すでに登録してあれば、何もしない。 */
export function registerCoreBackstage(registry: BackstageRegistry): void {
  if (registry.get("new") !== undefined) return;
  registry.register({
    id: "new",
    title: { key: "backstage.new" },
    icon: "$(new)",
    order: 0,
    action: "core.project.new",
    source: SOURCE,
  });
  registry.register({
    id: "open",
    title: { key: "backstage.open" },
    icon: "$(open)",
    order: 1,
    action: "core.project.open",
    source: SOURCE,
  });
  registry.register({
    id: "save",
    title: { key: "backstage.save" },
    icon: "$(save)",
    order: 2,
    when: "projectOpen",
    action: "core.project.save",
    source: SOURCE,
  });
  registry.register({
    id: "saveAs",
    title: { key: "backstage.saveAs" },
    icon: "$(duplicate)",
    order: 3,
    when: "projectOpen",
    action: "core.project.saveAs",
    source: SOURCE,
  });
  registerImportPage(registry, SOURCE);
  registerExportPage(registry, SOURCE);
}

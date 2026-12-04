// コアのコマンドのうち、この機能で実装済みの処理を結ぶ。結ばれないものは「未提供」のまま無効に並ぶ。
import { LOG_LEVELS, type LogLevel } from "../log-level";
import type { ProjectActions } from "../settings/folder-picker";
import type { Disposable } from "../types";
import type { CommandRegistry } from "./registry";

export interface LayoutControls {
  toggle: (region: "primarySidebar" | "secondarySidebar" | "bottom") => void;
  showPrimarySidebarView: (view: string) => void;
  /** ボトムパネルを開き、そのビュー（`output`・`jobs`・`problems`）を選ぶ。 */
  showBottomView: (view: string) => void;
}

export interface AppearanceControls {
  setTheme: (choice: "system" | "light" | "dark") => void;
  setLanguage: (choice: "system" | "ja" | "en") => void;
}

export interface CoreHandlerDeps {
  commands: CommandRegistry;
  actions: ProjectActions;
  layout: LayoutControls;
  appearance: AppearanceControls;
  openPalette: () => void;
  openSettings: () => void;
  openAbout: () => void;
  /** 設定画面を開き、そのページ（例: `advanced`）を選ぶ。 */
  openSettingsPage: (page: string) => void;
  /** 取り込み・書き出しのダイアログを開く。 */
  openTransfer: (kind: "import" | "export") => void;
  /** ログレベルを変える（設定にも保存する）。 */
}

export function provideCoreHandlers(deps: CoreHandlerDeps): Disposable {
  const { commands, actions, layout } = deps;
  const handles: Disposable[] = [];
  const provide = (id: string, run: (args?: unknown) => unknown) =>
    handles.push(commands.provide(id, run));

  provide("core.undo", () => actions.undo());
  provide("core.redo", () => actions.redo());
  provide("core.project.save", () => actions.save());
  provide("core.project.open", () => actions.openFolder());
  provide("core.project.new", () => actions.createNew());
  provide("core.project.openRecent", (args) =>
    typeof args === "string" ? actions.openRecent(args) : undefined,
  );
  // 012: 書き出し・取り込みのダイアログを開く（プロジェクトを開いていないときは、コマンドが無効）。
  provide("core.annotations.export", () => deps.openTransfer("export"));
  // 取り込みも同じ（取り込み中は、`transferRunning` で無効）。
  provide("core.annotations.import", () => deps.openTransfer("import"));
  provide("core.palette.open", () => deps.openPalette());
  provide("core.app.settings", () => deps.openSettings());
  provide("core.app.about", () => deps.openAbout());
  // 011: パレットだけ（リボンには出さない）。
  provide("core.extensions.pythonJobs", () => layout.showBottomView("jobs"));

  provide("core.view.primarySidebar.toggle", () =>
    layout.toggle("primarySidebar"),
  );
  provide("core.view.secondarySidebar.toggle", () =>
    layout.toggle("secondarySidebar"),
  );
  provide("core.view.bottom.toggle", () => layout.toggle("bottom"));

  provide("core.view.theme.set", (args) => {
    if (args === "system" || args === "light" || args === "dark")
      deps.appearance.setTheme(args);
  });
  provide("core.view.language.set", (args) => {
    if (args === "system" || args === "ja" || args === "en")
      deps.appearance.setLanguage(args);
  });

  for (const view of ["explorer", "labels", "search", "extensions"]) {
    provide(`core.primarySidebar.show.${view}`, () =>
      layout.showPrimarySidebarView(view),
    );
  }

  return {
    dispose() {
      for (const handle of handles) handle.dispose();
    },
  };
}

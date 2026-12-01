// サイドバー「拡張機能」を `ViewRegistry` の `extensions` に結ぶ。
// 同じ ID の登録で、コアの空の状態の案内が中身に差し替わる。リボンには何も足さない。
import {
  createComponent,
  createEffect,
  createRoot,
  createSignal,
} from "solid-js";
import { currentLanguage } from "../../i18n";
import type { ViewRegistry } from "../layout/views";
import type { TrustStore } from "../trust/store";
import type { Disposable } from "../types";
import type { Notify } from "./ExtensionList";
import { ExtensionsView } from "./ExtensionsView";
import { InstallButton } from "./InstallButton";
import type { ExtensionsPort } from "./port";
import { createRecommendationStore } from "./recommendations";
import type { ExtensionSelection } from "./selection";
import { createExtensionStore, type ExtensionStore } from "./store";

export interface RegisterExtensionsViewOptions {
  views: ViewRegistry;
  port: ExtensionsPort;
  /** [導入…] の処理。 */
  onInstall: () => void;
  /** 信頼のストア。あれば、制限中の帯などを出す。 */
  trust?: TrustStore;
  /** 通知（操作の失敗など）。 */
  notify?: Notify;
  /** 外から選ぶ（問題の行から、該当の拡張機能を開く）。 */
  selection?: ExtensionSelection;
  /** 開いているプロジェクトのフォルダ。あれば、「推奨」の節を出す（変わったら読み直す）。 */
  projectFolder?: {
    get(): string | null;
    subscribe(listener: () => void): () => void;
  };
}

export function registerExtensionsView(
  options: RegisterExtensionsViewOptions,
): Disposable & { store: ExtensionStore } {
  const store = createExtensionStore({
    port: options.port,
    language: currentLanguage,
  });
  void store.refresh();
  const folder = options.projectFolder;
  const recommendations = folder
    ? createRecommendationStore({
        port: options.port,
        folder: () => folder.get(),
        installed: () => store.rows(),
      })
    : undefined;
  // 一覧が変わったとき・プロジェクトを開閉したとき・拡張機能が変わったときに、推奨を読み直す。
  const [watchFolder, stopWatchingFolder] = (() => {
    const [value, set] = createSignal(0);
    const off = folder?.subscribe(() => set((n) => n + 1));
    return [value, () => off?.()] as const;
  })();
  const stopEffect = createRoot((disposeRoot) => {
    createEffect(() => {
      store.rows();
      watchFolder();
      void recommendations?.refresh();
    });
    return disposeRoot;
  });
  const registration = options.views.register({
    id: "extensions",
    title: { key: "view.extensions.title" },
    icon: "$(extension)",
    location: "primarySidebar",
    source: "core",
    // 見出しの右端のアイコン（インストール）
    headerActions: () =>
      createComponent(InstallButton, { onInstall: options.onInstall }),
    render: () =>
      createComponent(ExtensionsView, {
        store,
        onInstall: options.onInstall,
        port: options.port,
        trust: options.trust,
        selection: options.selection,
        recommendations,
        notify: options.notify,
      }),
  });
  return {
    store,
    dispose() {
      registration.dispose();
      stopEffect();
      stopWatchingFolder();
      recommendations?.dispose();
      store.dispose();
    },
  };
}

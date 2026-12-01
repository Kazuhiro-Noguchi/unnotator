// ステータスバーの「拡張機能を読み込んでいます」。拡張機能を読み込んでいる最中だけ出て、終わると消える。
import { currentLanguage, onLanguageChange, t } from "../i18n";
import type { StatusStore } from "../shell/status/store";
import type { ExtensionHost } from "./service";

export const LOADING_STATUS_KEY = { source: "core", id: "extensions.loading" };

/** 読み込み中の表示を、ホストの状態に結ぶ。解除する関数を返す。 */
export function bindLoadingStatus(options: {
  host: Pick<ExtensionHost, "loading" | "onDidChangeLoading">;
  status: Pick<StatusStore, "setItem">;
}): () => void {
  const { host, status } = options;
  const update = () => {
    if (!host.loading()) {
      status.setItem(null, LOADING_STATUS_KEY);
      return;
    }
    status.setItem(
      {
        ...LOADING_STATUS_KEY,
        alignment: "left",
        priority: 40,
        text: t("extensions.loading", currentLanguage()),
      },
      LOADING_STATUS_KEY,
    );
  };
  const offHost = host.onDidChangeLoading(update);
  const offLanguage = onLanguageChange(update);
  update();
  return () => {
    offHost();
    offLanguage();
    status.setItem(null, LOADING_STATUS_KEY);
  };
}

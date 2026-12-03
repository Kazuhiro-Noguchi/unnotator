// ステータスバーの「制限モード」の印（011 T059）。制限中だけ出る。クリックで、信頼の選択を開く。
import { currentLanguage, onLanguageChange, t } from "../../i18n";
import type { StatusStore } from "../status/store";
import { isRestricted, type TrustStore } from "./store";

export const TRUST_STATUS_KEY = { source: "core", id: "trust.restricted" };
export const TRUST_CHOOSE_COMMAND = "core.trust.choose";

export function bindTrustStatus(options: {
  store: TrustStore;
  status: Pick<StatusStore, "setItem">;
}): () => void {
  const { store, status } = options;
  const update = () => {
    if (!isRestricted(store.state())) {
      status.setItem(null, TRUST_STATUS_KEY);
      return;
    }
    const language = currentLanguage();
    status.setItem(
      {
        ...TRUST_STATUS_KEY,
        alignment: "left",
        priority: 50,
        text: t("trust.status.restricted", language),
        tooltip: t("trust.status.tooltip", language),
        command: TRUST_CHOOSE_COMMAND,
      },
      TRUST_STATUS_KEY,
    );
  };
  update();
  const offStore = store.subscribe(update);
  const offLanguage = onLanguageChange(update);
  return () => {
    offStore();
    offLanguage();
    status.setItem(null, TRUST_STATUS_KEY);
  };
}

// 「拡張機能」の見出しの右端の、インストールのアイコンボタン。
import { Icon } from "../Icon";
import { useT } from "../solid";

export function InstallButton(props: { onInstall: () => void }) {
  const t = useT();
  return (
    <button
      type="button"
      class="button icon-button extensions-install"
      aria-label={t("extensions.install")}
      title={t("extensions.install")}
      onClick={() => props.onInstall()}
    >
      <Icon name="$(plus)" size={16} />
    </button>
  );
}

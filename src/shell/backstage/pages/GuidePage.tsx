import type { MessageKey } from "../../../i18n";
import { useT } from "../../solid";

/** 中身がまだ無いタブの案内（取り込み・書き出しの中身は、後続のタスクで作る）。 */
export function GuidePage(props: { message: MessageKey }) {
  const t = useT();
  return <p class="backstage-guide">{t(props.message)}</p>;
}

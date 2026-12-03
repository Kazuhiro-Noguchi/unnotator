// 拡張機能のアイコン。マニフェストの `icon` があれば、その画像を出す。無い・読めないときは、
// 既定の絵（`$(extension)` = ブロック）を出す。画像として読むので、拡張機能の SVG は何も実行できない。
import { createEffect, createSignal, Show } from "solid-js";
import { Icon } from "../Icon";
import { extensionIconUrl } from "./icon-url";

export function ExtensionIcon(props: {
  extId: string;
  icon: string | null;
  size?: number;
}) {
  const size = () => props.size ?? 24;
  const [failed, setFailed] = createSignal(false);
  // 別のアイコンになったら、読み込みの失敗の記録をやり直す。
  createEffect(() => {
    void props.icon;
    setFailed(false);
  });
  const url = () =>
    props.icon === null ? null : extensionIconUrl(props.extId, props.icon);
  return (
    <span
      class="extension-icon"
      style={{ width: `${size()}px`, height: `${size()}px` }}
      aria-hidden="true"
    >
      <Show
        when={!failed() ? url() : null}
        fallback={<Icon name="$(extension)" size={size()} />}
      >
        {(src) => (
          <img
            class="extension-icon-image"
            src={src()}
            alt=""
            width={size()}
            height={size()}
            draggable={false}
            onError={() => setFailed(true)}
          />
        )}
      </Show>
    </span>
  );
}

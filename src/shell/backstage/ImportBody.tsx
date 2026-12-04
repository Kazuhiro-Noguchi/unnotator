// インポートのダイアログの中身。「アセットの追加」（本体の機能。既定）と「アノテーションのインポート」（拡張機能）を切り替える。
import { createSignal, For, type JSX, Show } from "solid-js";
import { useT } from "../solid";
import AssetAddPage, { type AssetAddDeps } from "./pages/AssetAddPage";
import { GuidePage } from "./pages/GuidePage";
import ImportPage, { type ImportPageDeps } from "./pages/ImportPage";

type Kind = "assets" | "convert" | "annotations";
const KINDS: readonly Kind[] = ["assets", "convert", "annotations"];

export default function ImportBody(props: {
  assetAdd: AssetAddDeps | null;
  annotations: ImportPageDeps | null;
}): JSX.Element {
  const t = useT();
  const [kind, setKind] = createSignal<Kind>("assets");
  return (
    <div class="import-body">
      <div class="import-kind" role="tablist">
        <For each={KINDS}>
          {(k) => (
            <button
              type="button"
              role="tab"
              class="button import-kind-tab"
              aria-selected={kind() === k}
              onClick={() => setKind(k)}
            >
              {t(`assetAdd.kind.${k}`)}
            </button>
          )}
        </For>
      </div>
      <Show when={kind() === "assets"}>
        {props.assetAdd === null ? (
          <GuidePage message="backstage.import.guide" />
        ) : (
          <AssetAddPage deps={props.assetAdd} />
        )}
      </Show>
      <Show when={kind() !== "assets"}>
        {props.annotations === null ? (
          <GuidePage message="backstage.import.guide" />
        ) : (
          <ImportPage
            deps={props.annotations}
            target={kind() === "convert" ? "assets" : "annotations"}
          />
        )}
      </Show>
    </div>
  );
}

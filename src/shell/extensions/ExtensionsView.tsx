// サイドバー「拡張機能」の骨格（011 T014）。一覧の枠・ツールバー・空の状態。
// 行の描画・操作（有効 / 無効・削除・検索）は ExtensionList、推奨の案内は RecommendationsSection。
// 拡張機能の文字列は、ストアが `sanitizeText` を通したものを、Solid の通常の挿入（textContent）で出す。
import { Show } from "solid-js";
import { fromStore, useT } from "../solid";
import { RestrictedBanner } from "../trust/RestrictedBanner";
import type { TrustStore } from "../trust/store";
import { ExtensionList, type Notify } from "./ExtensionList";
import type { ExtensionsPort } from "./port";
import { RecommendationsSection } from "./RecommendationsSection";
import type { RecommendationStore } from "./recommendations";
import type { ExtensionSelection } from "./selection";
import type { ExtensionStore } from "./store";

export interface ExtensionsViewProps {
  store: ExtensionStore;
  /** [導入…] の処理（後続のタスクが結ぶ）。 */
  onInstall: () => void;
  /** 行の詳細（権限）に使う。無ければ、詳細は出さない。 */
  port?: ExtensionsPort | undefined;
  /** 信頼のストア。あれば、制限中の帯と、止めた起動の印を出す。 */
  trust?: TrustStore | undefined;
  /** 推奨のストア。あれば、「推奨」の節を出す。 */
  recommendations?: RecommendationStore | undefined;
  /** 通知（操作の失敗など）。 */
  notify?: Notify | undefined;
  /** 外から選ぶ（問題の行から、該当の拡張機能を開く。FR-023）。 */
  selection?: ExtensionSelection | undefined;
}

export function ExtensionsView(props: ExtensionsViewProps) {
  const t = useT();
  const rows = () => props.store.rows();
  const trust = props.trust;
  const blocked = trust
    ? fromStore(() => trust.state().blocked, trust.subscribe)
    : () => new Map<string, number>();
  return (
    <div class="extensions-view">
      <Show when={props.trust}>
        {(store) => <RestrictedBanner store={store()} />}
      </Show>
      <Show when={props.store.error()}>
        <p class="extensions-error" role="alert">
          {t("extensions.loadError")}
        </p>
      </Show>
      <Show when={props.recommendations}>
        {(recommendations) => (
          <RecommendationsSection
            store={recommendations()}
            port={props.port}
            onInstall={props.onInstall}
            onChanged={() => void props.store.refresh()}
            notify={props.notify}
          />
        )}
      </Show>
      <Show
        when={rows().length > 0}
        fallback={
          // 最初の読み込みが終わるまでは、空の状態を出さない（一瞬の点滅を避ける）。
          <Show when={props.store.loaded()}>
            <div class="extensions-empty">
              <p>{t("extensions.empty")}</p>
              <button type="button" class="button" onClick={props.onInstall}>
                {t("extensions.install")}
              </button>
            </div>
          </Show>
        }
      >
        <div class="extensions-toolbar">
          <button type="button" class="button" onClick={props.onInstall}>
            {t("extensions.install")}
          </button>
        </div>
        <ExtensionList
          rows={rows}
          port={props.port}
          blocked={(id) => (blocked().get(id) ?? 0) > 0}
          onChanged={() => void props.store.refresh()}
          notify={props.notify}
          selection={props.selection}
        />
      </Show>
    </div>
  );
}

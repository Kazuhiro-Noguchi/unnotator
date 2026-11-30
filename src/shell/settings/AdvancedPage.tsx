// 設定画面の「詳細設定」ページ（011 T060。ui-behavior.md の 6）。
// 節の並び: 開発者モード（US6 で足す。`sections.add`）→ 信頼したフォルダ。
import {
  createSignal,
  For,
  type JSX,
  onCleanup,
  onMount,
  Show,
} from "solid-js";
import type { ExtensionsPort } from "../extensions/port";
import { fromStore, useT } from "../solid";
import type { TrustStore } from "../trust/store";

export type AdvancedSection = {
  id: string;
  /** 小さいほど上。既定 100（信頼したフォルダの節と同じ。同じなら足した順）。 */
  order?: number;
  render: () => JSX.Element;
};

/** 詳細設定ページに足す節の登録簿。 */
export function createAdvancedSections() {
  const sections: AdvancedSection[] = [];
  const listeners = new Set<() => void>();
  return {
    add(section: AdvancedSection): void {
      if (sections.some((s) => s.id === section.id)) return;
      sections.push(section);
      for (const listener of [...listeners]) listener();
    },
    list: (): readonly AdvancedSection[] => [...sections],
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

export type AdvancedSections = ReturnType<typeof createAdvancedSections>;

/** 信頼したフォルダの一覧と [取り消し]。 */
function TrustedFolders(props: {
  port: Pick<ExtensionsPort, "trustList">;
  trust: Pick<TrustStore, "revoke">;
}) {
  const t = useT();
  const [folders, setFolders] = createSignal<string[]>([]);
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal<string | null>(null);
  let alive = true;
  onCleanup(() => {
    alive = false;
  });

  async function load(): Promise<void> {
    try {
      const list = await props.port.trustList();
      if (alive) {
        setFolders(list);
        setError(null);
      }
    } catch {
      if (alive) setError(t("settings.advanced.trust.loadError"));
    }
  }
  onMount(() => void load());

  async function revoke(folder: string): Promise<void> {
    setBusy(folder);
    try {
      await props.trust.revoke(folder);
    } catch {
      if (alive) setError(t("settings.advanced.trust.revokeError"));
      if (alive) setBusy(null);
      return;
    }
    if (alive) setBusy(null);
    await load();
  }

  return (
    <section data-section="trust" class="advanced-section">
      <h4>{t("settings.advanced.trust.title")}</h4>
      <p class="settings-help">{t("settings.advanced.trust.help")}</p>
      <Show when={error()}>
        {(message) => (
          <p class="settings-error" role="alert">
            <span aria-hidden="true">⚠ </span>
            {message()}
          </p>
        )}
      </Show>
      <Show
        when={folders().length > 0}
        fallback={
          <Show when={error() === null}>
            <p>{t("settings.advanced.trust.empty")}</p>
          </Show>
        }
      >
        <ul class="trusted-folders">
          <For each={folders()}>
            {(folder) => (
              <li class="trusted-folder">
                <code class="trusted-folder-path">{folder}</code>
                <button
                  type="button"
                  class="button"
                  disabled={busy() !== null}
                  onClick={() => void revoke(folder)}
                >
                  {t("settings.advanced.trust.revoke")}
                </button>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  );
}

const TRUST_ORDER = 100;

export function AdvancedPage(props: {
  port: Pick<ExtensionsPort, "trustList">;
  trust: Pick<TrustStore, "revoke">;
  sections: AdvancedSections;
}) {
  const extra = fromStore(props.sections.list, props.sections.subscribe);
  const ordered = () => {
    const all: AdvancedSection[] = [
      ...extra(),
      {
        id: "trust",
        order: TRUST_ORDER,
        render: () => <TrustedFolders port={props.port} trust={props.trust} />,
      },
    ];
    return all
      .map((section, index) => ({ section, index }))
      .sort(
        (a, b) =>
          (a.section.order ?? 100) - (b.section.order ?? 100) ||
          a.index - b.index,
      )
      .map(({ section }) => section);
  };
  return <For each={ordered()}>{(section) => section.render()}</For>;
}

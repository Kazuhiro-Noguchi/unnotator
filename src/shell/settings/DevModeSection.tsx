// 「詳細設定」ページの開発者モードの節（011 T080。contracts/ui-behavior.md の 6）。
// スイッチ（既定オフ）。オンのときだけ、開発用フォルダの一覧（追加・削除）を出す。
// 開発者モードでも、実行の場・権限・通信の制限は緩まない。権限の確認・同意の取り方にも触れない。
import { createSignal, For, onCleanup, onMount, Show } from "solid-js";
import { useT } from "../solid";
import type { AdvancedSection } from "./AdvancedPage";
import type { Action, DevModePort, PickFolder } from "./dev-mode";

export type { DevModePort } from "./dev-mode";

export const DEV_MODE_ORDER = 10;

function DevModeSettings(props: { port: DevModePort; pickFolder: PickFolder }) {
  const t = useT();
  const [enabled, setEnabled] = createSignal(false);
  const [folders, setFolders] = createSignal<string[]>([]);
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);
  let alive = true;
  onCleanup(() => {
    alive = false;
  });

  async function load(): Promise<void> {
    try {
      const state = await props.port.devModeGet();
      if (!alive) return;
      setEnabled(state.enabled);
      setFolders(state.folders);
      setError(null);
    } catch {
      if (alive) setError(t("settings.advanced.devMode.loadError"));
    }
  }
  onMount(() => void load());

  async function toggle(next: boolean, box: HTMLInputElement): Promise<void> {
    setBusy(true);
    try {
      await props.port.devModeSet(next);
    } catch {
      box.checked = enabled();
      if (alive) {
        setError(t("settings.advanced.devMode.saveError"));
        setBusy(false);
      }
      return;
    }
    if (!alive) return;
    setBusy(false);
    setEnabled(next);
    await load();
  }

  async function change(run: Action): Promise<void> {
    setBusy(true);
    try {
      await run();
    } catch {
      if (alive) setError(t("settings.advanced.devMode.folderError"));
    }
    if (!alive) return;
    setBusy(false);
    await load();
  }

  const add = () =>
    change(async () => {
      const path = await props.pickFolder();
      if (path === null) return;
      await props.port.devModeAddFolder?.(path);
    });

  return (
    <section data-section="devmode" class="advanced-section">
      <h4>{t("settings.advanced.devMode.title")}</h4>
      <label class="devmode-switch-label">
        <input
          type="checkbox"
          role="switch"
          aria-checked={enabled()}
          class="devmode-switch"
          checked={enabled()}
          disabled={busy()}
          onChange={(event) =>
            void toggle(event.currentTarget.checked, event.currentTarget)
          }
        />
        <span>{t("settings.advanced.devMode.switch")}</span>
      </label>
      <p class="settings-help">{t("settings.advanced.devMode.help")}</p>
      <Show when={error()}>
        {(message) => (
          <p class="settings-error" role="alert">
            <span aria-hidden="true">⚠ </span>
            {message()}
          </p>
        )}
      </Show>
      <Show when={enabled()}>
        <div class="devmode-folders">
          <h5>{t("settings.advanced.devMode.folders")}</h5>
          <Show
            when={folders().length > 0}
            fallback={<p>{t("settings.advanced.devMode.empty")}</p>}
          >
            <ul class="trusted-folders">
              <For each={folders()}>
                {(folder) => (
                  <li class="trusted-folder">
                    <code class="devmode-folder-path trusted-folder-path">
                      {folder}
                    </code>
                    <Show when={props.port.devModeRemoveFolder}>
                      {(remove) => (
                        <button
                          type="button"
                          class="button"
                          disabled={busy()}
                          onClick={() => void change(() => remove()(folder))}
                        >
                          {t("settings.advanced.devMode.remove")}
                        </button>
                      )}
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show when={props.port.devModeAddFolder}>
            <button
              type="button"
              class="button"
              disabled={busy()}
              onClick={() => void add()}
            >
              {t("settings.advanced.devMode.add")}
            </button>
          </Show>
        </div>
      </Show>
    </section>
  );
}

/** `createAdvancedSections().add` に渡す節。 */
export function createDevModeSection(options: {
  port: DevModePort;
  pickFolder: PickFolder;
}): AdvancedSection {
  return {
    id: "devmode",
    order: DEV_MODE_ORDER,
    render: () => (
      <DevModeSettings port={options.port} pickFolder={options.pickFolder} />
    ),
  };
}

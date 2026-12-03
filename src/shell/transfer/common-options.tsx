// 書き出しの共通の設定の部品（T027。contracts/ui-behavior.md の 2）:
// 対象のアセット（全件 / 完了のみ / 選択中）・対象のラベル（すべて / 選んだもの）・出力先（ファイル / フォルダ）。
import { createSignal, For, Show } from "solid-js";
import type { MessageKey } from "../../i18n";
import { useT } from "../solid";
import type { TransferScope } from "./port";
import type { PorterEntry } from "./porters";

export type AssetChoice = "all" | "done" | "selected";
export type LabelMode = "all" | "chosen";

/** 画面の入力の値。 */
export interface CommonValue {
  assets: AssetChoice;
  labelMode: LabelMode;
  labelIds: string[];
  location: string;
}

export const initialCommonValue = (): CommonValue => ({
  assets: "all",
  labelMode: "all",
  labelIds: [],
  location: "",
});

export interface LabelChoice {
  id: string;
  name: string;
}

/** 出力先を選ぶ入口（OS のダイアログ。開けないときは、呼び出し側がパス入力に戻す）。 */
export interface PickLocationOptions {
  kind: "file" | "folder";
  title: string;
  extensions: string[];
}

/** 選んだパス。キャンセルは `null`。 */
export type PickedPath = Promise<string | null>;

export type PickLocation = (options: PickLocationOptions) => PickedPath;

/** 入力の値を、IPC の対象にする。 */
export function toScope(
  value: CommonValue,
  selectedAssetIds: readonly string[],
): TransferScope {
  const assets =
    value.assets === "selected"
      ? { selected: [...selectedAssetIds] }
      : value.assets;
  return {
    assets,
    labelIds: value.labelMode === "chosen" ? [...value.labelIds] : null,
  };
}

/** 実行できない理由（無ければ `null`）。 */
export function commonProblem(
  value: CommonValue,
  selectedCount: number,
): MessageKey | null {
  if (value.assets === "selected" && selectedCount === 0)
    return "transfer.reason.noSelection";
  if (value.labelMode === "chosen" && value.labelIds.length === 0)
    return "transfer.reason.noLabels";
  if (value.location.trim() === "") return "transfer.reason.noLocation";
  return null;
}

export function CommonOptions(props: {
  porter: PorterEntry;
  value: CommonValue;
  onChange: (next: CommonValue) => void;
  selectedCount: number;
  labels: readonly LabelChoice[];
  pickLocation: PickLocation;
  disabled?: boolean;
}) {
  const t = useT();
  const [picking, setPicking] = createSignal(false);
  const set = (patch: Partial<CommonValue>) =>
    props.onChange({ ...props.value, ...patch });
  const isFolder = () => props.porter.output === "folder";

  const browse = async () => {
    setPicking(true);
    try {
      const picked = await props.pickLocation({
        kind: isFolder() ? "folder" : "file",
        title: t(
          isFolder()
            ? "transfer.location.pickFolder"
            : "transfer.location.pickFile",
        ),
        extensions: props.porter.fileExtensions,
      });
      if (picked !== null) set({ location: picked });
    } finally {
      setPicking(false);
    }
  };

  const toggleLabel = (id: string) =>
    set({
      labelIds: props.value.labelIds.includes(id)
        ? props.value.labelIds.filter((x) => x !== id)
        : [...props.value.labelIds, id],
    });

  const assetOptions: { value: AssetChoice; label: MessageKey }[] = [
    { value: "all", label: "transfer.assets.all" },
    { value: "done", label: "transfer.assets.done" },
    { value: "selected", label: "transfer.assets.selected" },
  ];

  return (
    <div class="transfer-common">
      <fieldset class="transfer-group" disabled={props.disabled}>
        <legend>{t("transfer.assets.title")}</legend>
        <For each={assetOptions}>
          {(option) => {
            const unavailable = () =>
              option.value === "selected" && props.selectedCount === 0;
            return (
              <label
                class="transfer-choice"
                title={
                  unavailable() ? t("transfer.assets.noSelection") : undefined
                }
              >
                <input
                  type="radio"
                  name="transfer-assets"
                  value={option.value}
                  checked={props.value.assets === option.value}
                  disabled={unavailable()}
                  onChange={() => set({ assets: option.value })}
                />
                <span>{t(option.label)}</span>
              </label>
            );
          }}
        </For>
      </fieldset>

      <fieldset class="transfer-group" disabled={props.disabled}>
        <legend>{t("transfer.labels.title")}</legend>
        <label class="transfer-choice">
          <input
            type="radio"
            name="transfer-labels"
            value="all"
            checked={props.value.labelMode === "all"}
            onChange={() => set({ labelMode: "all" })}
          />
          <span>{t("transfer.labels.all")}</span>
        </label>
        <label class="transfer-choice">
          <input
            type="radio"
            name="transfer-labels"
            value="chosen"
            checked={props.value.labelMode === "chosen"}
            disabled={props.labels.length === 0}
            onChange={() => set({ labelMode: "chosen" })}
          />
          <span>{t("transfer.labels.chosen")}</span>
        </label>
        <Show when={props.value.labelMode === "chosen"}>
          <div class="transfer-label-list">
            <For each={props.labels}>
              {(label) => (
                <label class="transfer-choice">
                  <input
                    type="checkbox"
                    class="transfer-label-choice"
                    checked={props.value.labelIds.includes(label.id)}
                    onChange={() => toggleLabel(label.id)}
                  />
                  <span>{label.name}</span>
                </label>
              )}
            </For>
          </div>
        </Show>
      </fieldset>

      <div class="field">
        <label for="transfer-location">
          {t(
            isFolder() ? "transfer.location.folder" : "transfer.location.file",
          )}
        </label>
        <div class="transfer-location-row">
          <input
            id="transfer-location"
            class="palette-input transfer-location"
            type="text"
            value={props.value.location}
            disabled={props.disabled}
            placeholder={
              props.porter.fileExtensions.length > 0 && !isFolder()
                ? props.porter.fileExtensions.join(" ")
                : undefined
            }
            onInput={(event) => set({ location: event.currentTarget.value })}
          />
          <button
            type="button"
            class="button transfer-browse"
            disabled={props.disabled || picking()}
            onClick={() => void browse()}
          >
            {t("transfer.location.browse")}
          </button>
        </div>
      </div>
    </div>
  );
}

// 形式ごとの設定のフォーム（T051。contracts/ui-behavior.md の 4、research.md R4）。
// `optionsSchema` から作る。拡張機能の文字（title・description・項目名・選択肢）は `sanitizeText` を通し、
// 長さを制限して、テキストとしてだけ出す（HTML として解釈しない）。描けない構造のときは、フォームの代わりに案内を出す。
import {
  createEffect,
  createMemo,
  createUniqueId,
  For,
  type JSX,
  Match,
  Show,
  Switch,
} from "solid-js";
import { format } from "../../../i18n";
import { sanitizeText } from "../../sanitize-text";
import { useT } from "../../solid";
import {
  analyzeSchema,
  applyDefaults,
  type FieldError,
  type OptionField,
  validateOptions,
} from "./schema";

const LABEL_MAX = 80;
const DESCRIPTION_MAX = 500;
const CHOICE_MAX = 80;
const ITEMS_SHOWN = 10;
/** 選択肢がこの件数以下ならラジオ、超えたらドロップダウン。 */
const RADIO_MAX = 5;

type Values = Record<string, unknown>;

export default function OptionsForm(props: {
  schema: Record<string, unknown>;
  value: Values;
  onChange: (next: Values) => void;
  /** 設定が実行できる状態か（エラーが無く、描ける）の変化。 */
  onValidity?: ((ok: boolean) => void) | undefined;
  disabled?: boolean;
}) {
  const t = useT();
  const prefix = createUniqueId();
  const analysis = createMemo(() => analyzeSchema(props.schema));
  const errors = createMemo((): Record<string, FieldError> => {
    const a = analysis();
    if (!a.ok) return {};
    const result = validateOptions(
      a.fields,
      applyDefaults(a.fields, props.value),
    );
    return result.ok ? {} : result.errors;
  });

  createEffect(() => {
    props.onValidity?.(analysis().ok && Object.keys(errors()).length === 0);
  });

  const set = (key: string, next: unknown) => {
    const copy: Values = { ...props.value };
    if (next === undefined) delete copy[key];
    else copy[key] = next;
    props.onChange(copy);
  };

  const errorText = (error: FieldError) =>
    format(t(`transfer.options.error.${error.code}`), {
      limit: error.limit ?? "",
    });

  return (
    <fieldset class="options-form" disabled={props.disabled}>
      <Switch>
        <Match when={analysis()} keyed>
          {(a) =>
            a.ok ? (
              <For each={a.fields}>
                {(field) => (
                  <FieldView
                    field={field}
                    id={`${prefix}-${field.key}`}
                    value={props.value[field.key]}
                    error={errors()[field.key]}
                    onSet={(next) => set(field.key, next)}
                    errorText={errorText}
                  />
                )}
              </For>
            ) : (
              <p class="options-unsupported" role="status">
                {format(t("transfer.options.unsupported"), {
                  items:
                    a.unsupported
                      .slice(0, ITEMS_SHOWN)
                      .map((name) => sanitizeText(name, LABEL_MAX))
                      .join(", ") +
                    (a.unsupported.length > ITEMS_SHOWN ? ", …" : ""),
                })}
              </p>
            )
          }
        </Match>
      </Switch>
    </fieldset>
  );
}

function FieldView(props: {
  field: OptionField;
  id: string;
  value: unknown;
  error: FieldError | undefined;
  onSet: (next: unknown) => void;
  errorText: (error: FieldError) => string;
}): JSX.Element {
  const t = useT();
  const field = () => props.field;
  const label = () => sanitizeText(field().title ?? field().key, LABEL_MAX);
  const effective = () =>
    props.value === undefined ? field().default : props.value;
  const choiceText = (choice: string | number) =>
    sanitizeText(String(choice), CHOICE_MAX);
  const invalid = () => (props.error === undefined ? undefined : "true");
  const describedBy = () =>
    props.error === undefined ? undefined : `${props.id}-error`;

  const control = (): JSX.Element => {
    const f = field();
    switch (f.kind) {
      case "boolean":
        return (
          <input
            id={props.id}
            type="checkbox"
            role="switch"
            class="options-switch"
            aria-checked={effective() === true}
            checked={effective() === true}
            aria-invalid={invalid()}
            aria-describedby={describedBy()}
            onChange={(event) => props.onSet(event.currentTarget.checked)}
          />
        );
      case "string":
        return (
          <input
            id={props.id}
            type="text"
            class="palette-input options-text"
            value={
              typeof effective() === "string" ? (effective() as string) : ""
            }
            aria-invalid={invalid()}
            aria-describedby={describedBy()}
            onInput={(event) =>
              props.onSet(
                event.currentTarget.value === ""
                  ? undefined
                  : event.currentTarget.value,
              )
            }
          />
        );
      case "integer":
      case "number":
        return (
          <input
            id={props.id}
            type="number"
            class="palette-input options-number"
            step={f.kind === "integer" ? "1" : "any"}
            min={f.minimum}
            max={f.maximum}
            value={
              effective() === undefined || effective() === null
                ? ""
                : String(effective())
            }
            aria-invalid={invalid()}
            aria-describedby={describedBy()}
            onInput={(event) => {
              const text = event.currentTarget.value;
              if (text === "") return props.onSet(undefined);
              const n = Number(text);
              // 数にならない文字は、そのまま持ち、検査で「型」のエラーにする。
              props.onSet(Number.isFinite(n) ? n : text);
            }}
          />
        );
      case "enum": {
        const choices = f.choices ?? [];
        if (choices.length <= RADIO_MAX) {
          return (
            <div
              class="options-choices"
              role="radiogroup"
              aria-labelledby={`${props.id}-label`}
            >
              <For each={choices}>
                {(choice) => (
                  <label class="transfer-choice">
                    <input
                      type="radio"
                      name={props.id}
                      checked={effective() === choice}
                      onChange={() => props.onSet(choice)}
                    />
                    <span>{choiceText(choice)}</span>
                  </label>
                )}
              </For>
            </div>
          );
        }
        return (
          <select
            id={props.id}
            class="palette-input options-select"
            aria-invalid={invalid()}
            aria-describedby={describedBy()}
            onChange={(event) => {
              const picked = choices.find(
                (c) => String(c) === event.currentTarget.value,
              );
              props.onSet(picked);
            }}
          >
            <option value="" selected={effective() === undefined}>
              {t("transfer.options.choose")}
            </option>
            <For each={choices}>
              {(choice) => (
                <option
                  value={String(choice)}
                  selected={effective() === choice}
                >
                  {choiceText(choice)}
                </option>
              )}
            </For>
          </select>
        );
      }
      case "multi": {
        const chosen = () =>
          Array.isArray(effective()) ? (effective() as unknown[]) : [];
        return (
          <fieldset
            class="options-choices"
            aria-labelledby={`${props.id}-label`}
          >
            <For each={f.choices ?? []}>
              {(choice) => (
                <label class="transfer-choice">
                  <input
                    type="checkbox"
                    class="options-multi-choice"
                    checked={chosen().includes(choice)}
                    onChange={() => {
                      // 選択肢の宣言の順に並べる。
                      const next = (f.choices ?? []).filter((c) =>
                        c === choice
                          ? !chosen().includes(c)
                          : chosen().includes(c),
                      );
                      props.onSet(next.length === 0 ? undefined : next);
                    }}
                  />
                  <span>{choiceText(choice)}</span>
                </label>
              )}
            </For>
          </fieldset>
        );
      }
    }
  };

  return (
    <div class="field options-field" data-key={field().key}>
      <label id={`${props.id}-label`} class="options-label" for={props.id}>
        {label()}
        <Show when={field().required}>
          <span class="options-required" title={t("transfer.options.required")}>
            {" *"}
          </span>
        </Show>
      </label>
      {control()}
      <Show when={field().description}>
        {(text) => (
          <p class="options-description">
            {sanitizeText(text(), DESCRIPTION_MAX)}
          </p>
        )}
      </Show>
      <Show when={props.error}>
        {(error) => (
          <p class="options-error" id={`${props.id}-error`} role="alert">
            {props.errorText(error())}
          </p>
        )}
      </Show>
    </div>
  );
}

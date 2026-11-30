// 導入の確認のダイアログ（011 T025）。選択（OS のダイアログ）→ 確認 → 完了の 3 つ以内の画面。
// 名前・説明・発行元は拡張機能の文字列なので、`sanitizeText` を通し、文字として出す。
import { For, Match, Show, Switch } from "solid-js";
import { format } from "../../i18n";
import { Dialog } from "../overlays/Dialog";
import { sanitizeText } from "../sanitize-text";
import { useT } from "../solid";
import { describeFailure } from "./install-failure";
import type { InstallFlow, InstallState } from "./install-flow";
import {
  DecisionButtons,
  describePermission,
  PermissionRow,
} from "./PermissionRow";

const NAME_MAX = 64;
const VERSION_MAX = 64;
const DESCRIPTION_MAX = 400;
const ID_MAX = 128;

type Reviewing = Extract<InstallState, { phase: "reviewing" }>;
type Failed = Extract<InstallState, { phase: "failed" }>;
type Done = Extract<InstallState, { phase: "done" }>;

function Review(props: { flow: InstallFlow; state: () => Reviewing }) {
  const t = useT();
  const summary = () => props.state().summary;
  const isUpdate = () => summary().installed_versions.length > 0;
  const name = () =>
    sanitizeText(summary().display_name ?? summary().id, NAME_MAX);
  const description = () =>
    summary().description === null
      ? null
      : sanitizeText(summary().description ?? "", DESCRIPTION_MAX);
  const publisher = () =>
    summary().publisher === null
      ? null
      : sanitizeText(summary().publisher ?? "", NAME_MAX);
  return (
    <div data-screen="review">
      <h3 class="install-name">{name()}</h3>
      <dl class="install-facts">
        <dt>{t("extensions.install.version")}</dt>
        <dd>{sanitizeText(summary().version, VERSION_MAX)}</dd>
        <dt>{t("extensions.install.publisher")}</dt>
        <dd>
          {publisher() ||
            (props.state().needsPublisherConfirmation
              ? t("extensions.install.publisherUnknown")
              : t("extensions.install.publisherNone"))}
        </dd>
      </dl>
      <Show when={description()}>
        <p class="install-description">{description()}</p>
      </Show>
      <Show when={props.state().needsPublisherConfirmation}>
        <fieldset class="publisher-confirm">
          <legend>{t("extensions.install.publisherWarningTitle")}</legend>
          <p>{t("extensions.install.publisherWarning")}</p>
          <label class="publisher-confirm-check">
            <input
              type="checkbox"
              checked={props.state().publisherConfirmed}
              onChange={(event) =>
                props.flow.confirmPublisher(event.currentTarget.checked)
              }
            />
            <span>{t("extensions.install.publisherConfirm")}</span>
          </label>
          <small>{t("extensions.install.publisherNotConsent")}</small>
        </fieldset>
      </Show>
      <h4 class="install-section">
        {isUpdate()
          ? t("extensions.install.permissionsAdded")
          : t("extensions.install.permissions")}
      </h4>
      <Show
        when={props.state().permissions.length > 0}
        fallback={<p>{t("extensions.install.permissionsNone")}</p>}
      >
        <ul class="permission-list">
          <For each={props.state().permissions}>
            {(item) => (
              <PermissionRow permission={item.permission} risk={item.risk}>
                <DecisionButtons
                  label={describePermission(item.permission)}
                  value={props.state().decisions[item.permission]}
                  onChange={(decision) =>
                    props.flow.decide(item.permission, decision)
                  }
                />
              </PermissionRow>
            )}
          </For>
        </ul>
        <Show when={!props.flow.canInstall()}>
          <p class="install-hint">{t("extensions.install.permissionsHint")}</p>
        </Show>
      </Show>
      <div class="dialog-actions">
        <button
          type="button"
          class="button primary install-confirm"
          disabled={!props.flow.canInstall()}
          onClick={() => void props.flow.confirm()}
        >
          {t("extensions.install.confirm")}
        </button>
        <button
          type="button"
          class="button install-cancel"
          onClick={() => props.flow.cancel()}
        >
          {t("extensions.install.cancel")}
        </button>
      </div>
    </div>
  );
}

function Failure(props: { flow: InstallFlow; state: () => Failed }) {
  const t = useT();
  const view = () => describeFailure(props.state().failure);
  return (
    <div data-screen="failed">
      <p class="install-failure" role="alert">
        <strong>{t("extensions.install.failure.title")}</strong>
        <br />
        {view().text}
      </p>
      <Show when={view().problems.length > 0}>
        <ul class="install-problems">
          <For each={view().problems}>
            {(problem) => (
              <li>
                <code>{problem.pointer}</code> {problem.message}
              </li>
            )}
          </For>
        </ul>
      </Show>
      <div class="dialog-actions">
        <button
          type="button"
          class="button install-cancel"
          onClick={() => props.flow.cancel()}
        >
          {t("extensions.install.close")}
        </button>
      </div>
    </div>
  );
}

function Finished(props: { flow: InstallFlow; state: () => Done }) {
  const t = useT();
  return (
    <div data-screen="done">
      <p>
        {format(t("extensions.install.done"), {
          name: sanitizeText(props.state().name, NAME_MAX),
          version: sanitizeText(props.state().version, VERSION_MAX),
        })}
      </p>
      <small>{sanitizeText(props.state().id, ID_MAX)}</small>
      <div class="dialog-actions">
        <button
          type="button"
          class="button primary install-cancel"
          onClick={() => props.flow.cancel()}
        >
          {t("extensions.install.close")}
        </button>
      </div>
    </div>
  );
}

export function InstallDialog(props: { flow: InstallFlow }) {
  const t = useT();
  const phase = () => props.flow.state().phase;
  const visible = () => phase() !== "idle" && phase() !== "picking";
  const reviewing = () => props.flow.state() as Reviewing;
  const failed = () => props.flow.state() as Failed;
  const done = () => props.flow.state() as Done;
  return (
    <Show when={visible()}>
      <Dialog
        title={t("extensions.install.title")}
        onClose={() => props.flow.cancel()}
      >
        <Switch>
          <Match when={phase() === "inspecting"}>
            <p>{t("extensions.install.inspecting")}</p>
          </Match>
          <Match when={phase() === "installing"}>
            <p>{t("extensions.install.installing")}</p>
          </Match>
          <Match when={phase() === "reviewing"}>
            <Review flow={props.flow} state={reviewing} />
          </Match>
          <Match when={phase() === "failed"}>
            <Failure flow={props.flow} state={failed} />
          </Match>
          <Match when={phase() === "done"}>
            <Finished flow={props.flow} state={done} />
          </Match>
        </Switch>
      </Dialog>
    </Show>
  );
}

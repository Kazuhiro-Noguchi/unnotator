// 権限の 1 行（導入の確認・導入後の権限・009 の実行時の確認が共通で使う）。
// 強い権限の見た目は、コアが決める `risk` だけで決める（拡張機能の文字列では決まらない）。
//   code    : 別の枠（permission-strong）・警告色・専用アイコン・2 つの文言
//   network : 警告つき（permission-warning）
import { type JSX, Show } from "solid-js";
import { type MessageKey, t as translate } from "../../i18n";
import { Icon } from "../Icon";
import { sanitizeText } from "../sanitize-text";
import { useT } from "../solid";
import type { Decision } from "./install-flow";
import type { PermissionRisk } from "./port";

const NAME_MAX = 64;

/** 権限の説明。表にない権限は、名前をそのまま出す（拡張機能が文言を指定することはできない）。 */
export function describePermission(permission: string): string {
  const key = `host.permission.${permission}` as MessageKey;
  try {
    return translate(key) ?? sanitizeText(permission, NAME_MAX);
  } catch {
    return sanitizeText(permission, NAME_MAX);
  }
}

/** 権限の種類に合うアイコン。表にない権限は、リスクで決める（拡張機能の文字列では決まらない）。 */
export function permissionIcon(
  permission: string,
  risk: PermissionRisk,
): string {
  if (risk === "code") return "$(terminal)";
  if (risk === "network") return "$(globe)";
  if (permission === "project.read") return "$(eye)";
  if (permission === "project.write") return "$(pencil)";
  if (permission === "project.write") return "$(info)";
  if (permission === "fs.export") return "$(export)";
  if (permission === "fs.import") return "$(import)";
  return "$(extension)";
}

export function PermissionRow(props: {
  permission: string;
  risk: PermissionRisk;
  /** 状態（`data-state`）。 */
  state?: string;
  /** 操作（許可・拒否のボタンなど）。 */
  children?: JSX.Element;
}) {
  const t = useT();
  return (
    <li
      class="permission-row"
      classList={{
        "permission-strong": props.risk === "code",
        "permission-warning": props.risk === "network",
        "consent-warning": props.risk !== "normal",
      }}
      data-permission={sanitizeText(props.permission, NAME_MAX)}
      data-risk={props.risk}
      data-state={props.state}
    >
      <div class="permission-head">
        <span class="permission-icon">
          <Icon name={permissionIcon(props.permission, props.risk)} size={16} />
        </span>
        <span class="permission-name">
          {describePermission(props.permission)}
        </span>
        <Show when={props.risk === "code"}>
          <span class="permission-badge">
            {t("extensions.permission.code.title")}
          </span>
        </Show>
      </div>
      <Show when={props.risk === "network"}>
        <small class="permission-note">{t("host.consent.warning")}</small>
      </Show>
      <Show when={props.risk === "code"}>
        <small class="permission-note">
          {t("extensions.permission.code.build")}
        </small>
        <small class="permission-note">
          {t("extensions.permission.code.run")}
        </small>
      </Show>
      <Show when={props.children}>
        <div class="permission-controls">{props.children}</div>
      </Show>
    </li>
  );
}

/** 許可のトグルスイッチ（入 = 許可）。 */
export function PermissionToggle(props: {
  checked: boolean;
  label: string;
  disabled?: boolean | undefined;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label class="toggle-label">
      <input
        type="checkbox"
        role="switch"
        class="toggle-switch"
        aria-checked={props.checked}
        aria-label={props.label}
        checked={props.checked}
        disabled={props.disabled}
        onChange={(event) => props.onChange(event.currentTarget.checked)}
      />
    </label>
  );
}

/** 導入のときの許可 / 拒否。既定は未選択（切り替えて、はじめて選んだことになる）。 */
export function DecisionButtons(props: {
  value: Decision | undefined;
  label: string;
  onChange: (decision: Decision) => void;
}) {
  return (
    <PermissionToggle
      checked={props.value === "allow"}
      label={props.label}
      onChange={(checked) => props.onChange(checked ? "allow" : "deny")}
    />
  );
}

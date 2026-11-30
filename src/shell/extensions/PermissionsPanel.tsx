// 拡張機能の権限の詳細（011 T026）。許可・未許可の状態を見せ、許可（consent）・取り消し（revoke）ができる。
// 強い権限（`risk`）は、通常と別の枠で出す。
import { createEffect, createSignal, For, onCleanup, Show } from "solid-js";
import type { PermissionStateDto } from "../../ipc";
import { useT } from "../solid";
import {
  describePermission,
  PermissionRow,
  PermissionToggle,
} from "./PermissionRow";
import type { ExtensionsPort } from "./port";
import { riskOf } from "./store";

const RISK_ORDER = { code: 0, network: 1, normal: 2 } as const;

export function PermissionsPanel(props: {
  port: ExtensionsPort;
  extId: string;
}) {
  const t = useT();
  const [data, setData] = createSignal<PermissionStateDto | null>(null);
  const [failed, setFailed] = createSignal(false);
  const [busy, setBusy] = createSignal(false);

  async function load(): Promise<void> {
    const id = props.extId;
    try {
      const next = await props.port.permissions(id);
      if (id !== props.extId) return;
      setData(next);
      setFailed(false);
    } catch {
      if (id === props.extId) setFailed(true);
    }
  }

  createEffect(() => {
    void load();
  });
  const off = props.port.onPermissionsChanged((event) => {
    if (event.id === props.extId) void load();
  });
  onCleanup(off);

  const rows = () => {
    const current = data();
    if (current === null) return [];
    const pending = new Set(current.pending.map((p) => p.permission));
    return current.declared
      .map((permission, index) => ({
        permission,
        index,
        risk: riskOf(
          current.declared_risks.find((r) => r.permission === permission)
            ?.risk ?? "code",
        ),
        granted: !pending.has(permission),
      }))
      .sort(
        (a, b) => RISK_ORDER[a.risk] - RISK_ORDER[b.risk] || a.index - b.index,
      );
  };

  async function change(
    action: "consent" | "revoke",
    permission: string,
  ): Promise<void> {
    setBusy(true);
    try {
      await props.port[action](props.extId, [permission]);
    } catch {
      setFailed(true);
    } finally {
      await load();
      setBusy(false);
    }
  }

  return (
    <section class="permissions-panel">
      <h4 class="install-section">{t("extensions.permissions.title")}</h4>
      <Show when={failed()}>
        <p class="extensions-error" role="alert">
          {t("extensions.permissions.loadError")}
        </p>
      </Show>
      <Show when={data() !== null && rows().length === 0}>
        <p>{t("extensions.permissions.none")}</p>
      </Show>
      <ul class="permission-list">
        <For each={rows()}>
          {(item) => (
            <PermissionRow
              permission={item.permission}
              risk={item.risk}
              state={item.granted ? "granted" : "pending"}
            >
              <PermissionToggle
                checked={item.granted}
                label={describePermission(item.permission)}
                disabled={busy()}
                onChange={(checked) =>
                  void change(checked ? "consent" : "revoke", item.permission)
                }
              />
            </PermissionRow>
          )}
        </For>
      </ul>
    </section>
  );
}

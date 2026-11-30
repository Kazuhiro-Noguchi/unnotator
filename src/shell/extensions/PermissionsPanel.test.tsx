// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it } from "vitest";
import { t } from "../../i18n";
import type { PermissionStateDto } from "../../ipc";
import { PermissionsPanel } from "./PermissionsPanel";
import { createFakePort } from "./port";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function state(pending: string[]): PermissionStateDto {
  return {
    declared: ["project.read", "python.spawn", "network"],
    declared_risks: [
      { permission: "project.read", risk: "normal" },
      { permission: "python.spawn", risk: "code" },
      { permission: "network", risk: "network" },
    ],
    pending: pending.map((permission) => ({
      permission,
      warning: permission !== "project.read",
      risk: permission === "python.spawn" ? "code" : "normal",
    })),
  };
}

async function mount(initial: string[]) {
  let pending = initial;
  const fake = createFakePort({
    permissions: async () => state(pending),
    consent: async (_id: string, permissions: string[]) => {
      pending = pending.filter((p) => !permissions.includes(p));
    },
    revoke: async (_id: string, permissions: string[]) => {
      pending = [...pending, ...permissions];
    },
  });
  dispose = render(
    () => <PermissionsPanel port={fake.port} extId="acme.tool" />,
    document.body,
  );
  await tick();
  return fake;
}

const row = (permission: string) =>
  document.querySelector<HTMLElement>(`[data-permission="${permission}"]`);

describe("PermissionsPanel", () => {
  it("権限ごとの許可・未許可の状態が見える", async () => {
    await mount(["python.spawn"]);
    expect(row("project.read")?.getAttribute("data-state")).toBe("granted");
    expect(row("python.spawn")?.getAttribute("data-state")).toBe("pending");
    expect(
      row("project.read")?.querySelector<HTMLInputElement>(".toggle-switch")
        ?.checked,
    ).toBe(true);
    expect(
      row("python.spawn")?.querySelector<HTMLInputElement>(".toggle-switch")
        ?.checked,
    ).toBe(false);
  });

  it("許可していない権限は [許可] で consent を呼び、表示が変わる", async () => {
    const fake = await mount(["python.spawn"]);
    row("python.spawn")
      ?.querySelector<HTMLInputElement>("input.toggle-switch")
      ?.click();
    await tick();
    expect(fake.calls.filter((c) => c.name === "consent")[0]?.args).toEqual([
      "acme.tool",
      ["python.spawn"],
    ]);
    expect(row("python.spawn")?.getAttribute("data-state")).toBe("granted");
  });

  it("許可済みの権限は [取り消し] で revoke を呼び、表示が変わる", async () => {
    const fake = await mount([]);
    row("project.read")
      ?.querySelector<HTMLInputElement>("input.toggle-switch")
      ?.click();
    await tick();
    expect(fake.calls.filter((c) => c.name === "revoke")[0]?.args).toEqual([
      "acme.tool",
      ["project.read"],
    ]);
    expect(row("project.read")?.getAttribute("data-state")).toBe("pending");
  });

  it("強い権限は、通常と別の枠で、2 つの文言つきで出る", async () => {
    await mount([]);
    expect(row("python.spawn")?.classList.contains("permission-strong")).toBe(
      true,
    );
    expect(row("project.read")?.classList.contains("permission-strong")).toBe(
      false,
    );
    expect(row("python.spawn")?.textContent).toContain(
      t("extensions.permission.code.run"),
    );
    expect(row("network")?.classList.contains("permission-warning")).toBe(true);
  });

  it("権限の変更の通知で、その拡張機能だけ読み直す", async () => {
    const fake = await mount(["python.spawn"]);
    fake.emit("permissionsChanged", { id: "other.ext" });
    await tick();
    expect(fake.calls.filter((c) => c.name === "permissions")).toHaveLength(1);
    fake.emit("permissionsChanged", { id: "acme.tool" });
    await tick();
    expect(fake.calls.filter((c) => c.name === "permissions")).toHaveLength(2);
  });
});

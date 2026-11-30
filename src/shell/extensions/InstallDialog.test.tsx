// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, describe, expect, it } from "vitest";
import { type MessageKey, setLanguage, t } from "../../i18n";
import { InstallDialog } from "./InstallDialog";
import { createInstallFlow, type InstallFlow } from "./install-flow";
import { createFakePort, type FakePort, type PackageSummary } from "./port";
import { summary } from "./testing";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  setLanguage("ja");
});

const tick = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

async function open(
  inspected: PackageSummary = summary(),
  ports: Parameters<typeof createFakePort>[0] = {},
): Promise<{ fake: FakePort; flow: InstallFlow }> {
  const fake = createFakePort({
    inspect: async () => inspected,
    install: async () => ({
      id: inspected.id,
      version: inspected.version,
      already_installed: false,
    }),
    ...ports,
  });
  const flow = createInstallFlow({
    port: fake.port,
    pick: async () => "/tmp/a.unnoplugin",
    language: () => null,
  });
  dispose = render(() => <InstallDialog flow={flow} />, document.body);
  await flow.start();
  await tick();
  return { fake, flow };
}

const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const row = (permission: string) =>
  document.querySelector<HTMLElement>(`[data-permission="${permission}"]`);
function decide(permission: string, decision: "allow" | "deny") {
  const toggle = row(permission)?.querySelector<HTMLInputElement>(
    "input.toggle-switch",
  );
  if (!toggle) throw new Error(`スイッチが無い: ${permission}`);
  // 未選択からは、入にして許可。拒否は、入にしてから切にする。
  toggle.click();
  if (decision === "deny") toggle.click();
}
const confirmButton = () =>
  document.querySelector<HTMLButtonElement>("button.install-confirm");
const cancelButton = () =>
  document.querySelector<HTMLButtonElement>("button.install-cancel");

describe("InstallDialog: 確認の画面", () => {
  it("idle のときは何も出さない", async () => {
    const fake = createFakePort();
    const flow = createInstallFlow({
      port: fake.port,
      pick: async () => null,
    });
    dispose = render(() => <InstallDialog flow={flow} />, document.body);
    expect(dialog()).toBeNull();
  });

  it("名前・版・説明・発行元を出す。「確認済み」「公式」は書かない", async () => {
    await open();
    const text = dialog()?.textContent ?? "";
    expect(text).toContain("Acme Tool");
    expect(text).toContain("1.0.0");
    expect(text).toContain("説明");
    expect(text).toContain("Acme Inc.");
    expect(text).toContain(t("extensions.install.publisher", "ja"));
    expect(t("extensions.install.publisher", "ja")).toBe("発行元");
    expect(t("extensions.install.publisher", "en")).toBe("Publisher");
    expect(text).not.toMatch(/確認済み|公式|verified|official/i);
  });

  it("権限ごとにトグルスイッチがあり、既定は未選択。切り替えると選んだ状態になる", async () => {
    await open();
    for (const p of ["project.read", "python.spawn"]) {
      const toggle = row(p)?.querySelector<HTMLInputElement>(
        "input.toggle-switch",
      );
      expect(toggle?.getAttribute("role")).toBe("switch");
      expect(toggle?.checked).toBe(false);
      expect(row(p)?.querySelector(".permission-icon svg")).not.toBeNull();
    }
    decide("project.read", "allow");
    await tick();
    const on = row("project.read")?.querySelector<HTMLInputElement>(
      "input.toggle-switch",
    );
    expect(on?.checked).toBe(true);
  });

  it("risk が code の権限は、専用の枠で一覧の先頭に出て、2 つの文言を必ず出す（日英とも）", async () => {
    await open(
      summary({
        permissions: [
          { permission: "project.read", risk: "normal", granted: false },
          { permission: "python.spawn", risk: "code", granted: false },
        ],
      }),
    );
    const rows = [...document.querySelectorAll(".permission-list > li")];
    expect(rows[0]?.getAttribute("data-permission")).toBe("python.spawn");
    expect(rows[0]?.classList.contains("permission-strong")).toBe(true);
    expect(document.querySelectorAll(".permission-strong")).toHaveLength(1);
    for (const language of ["ja", "en"] as const) {
      setLanguage(language);
      await tick();
      const frame = row("python.spawn")?.textContent ?? "";
      expect(frame).toContain(t("extensions.permission.code.build", language));
      expect(frame).toContain(t("extensions.permission.code.run", language));
    }
    expect(t("extensions.permission.code.build", "ja")).toBe(
      "環境の構築でパッケージを取得する",
    );
    expect(t("extensions.permission.code.run", "ja")).toBe(
      "ユーザーの権限で任意のコードを実行できる",
    );
    expect(t("extensions.permission.code.build", "en")).toMatch(/package/i);
    expect(t("extensions.permission.code.run", "en")).toMatch(
      /arbitrary code/i,
    );
    expect(row("project.read")?.textContent).not.toContain(
      t("extensions.permission.code.run", "en"),
    );
  });

  it("network は警告つきで出す", async () => {
    await open(
      summary({
        permissions: [
          { permission: "network", risk: "network", granted: false },
        ],
        new_permissions: ["network"],
      }),
    );
    expect(row("network")?.classList.contains("permission-warning")).toBe(true);
    expect(row("network")?.classList.contains("permission-strong")).toBe(false);
    expect(row("network")?.textContent).toContain(t("host.consent.warning"));
  });

  it("[導入] は、すべての権限を選ぶまで押せない", async () => {
    await open();
    expect(confirmButton()?.disabled).toBe(true);
    decide("project.read", "allow");
    await tick();
    expect(confirmButton()?.disabled).toBe(true);
    decide("python.spawn", "deny");
    await tick();
    expect(confirmButton()?.disabled).toBe(false);
  });

  it("[導入] で導入し、許可した権限だけ consent を呼ぶ", async () => {
    const { fake } = await open();
    decide("project.read", "allow");
    decide("python.spawn", "deny");
    await tick();
    confirmButton()?.click();
    await tick();
    expect(fake.calls.map((c) => c.name)).toEqual([
      "inspect",
      "install",
      "consent",
    ]);
    expect(fake.calls[2]?.args).toEqual(["acme.tool", ["project.read"]]);
  });

  it("[キャンセル]・閉じる・Esc は、何も導入しない", async () => {
    for (const close of [
      () => cancelButton()?.click(),
      () =>
        document
          .querySelector<HTMLButtonElement>(".dialog-header button")
          ?.click(),
      () =>
        document.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        ),
    ]) {
      const { fake } = await open();
      decide("project.read", "allow");
      close();
      await tick();
      expect(dialog()).toBeNull();
      expect(fake.calls.map((c) => c.name)).toEqual(["inspect"]);
      dispose?.();
      document.body.innerHTML = "";
    }
  });

  it("更新のときは、増えた権限だけを出す", async () => {
    await open(
      summary({
        installed_versions: ["0.9.0"],
        new_permissions: ["python.spawn"],
      }),
    );
    expect(row("project.read")).toBeNull();
    expect(row("python.spawn")).not.toBeNull();
  });

  it("権限が増えない更新は、選ぶものが無く、すぐ導入できる", async () => {
    await open(summary({ installed_versions: ["0.9.0"], new_permissions: [] }));
    expect(document.querySelectorAll(".permission-list > li")).toHaveLength(0);
    expect(confirmButton()?.disabled).toBe(false);
  });
});

describe("InstallDialog: 拡張機能の文字列", () => {
  it("HTML は文字として出し、制御文字・長い文字列で枠を偽装できない", async () => {
    const forged = `<div class="permission-strong" data-permission="x">偽</div>`;
    await open(
      summary({
        display_name: `${forged}\u0000‮`,
        description: `${forged}${"あ".repeat(2000)}`,
        publisher: `${forged}\u0007${"x".repeat(500)}`,
      }),
    );
    expect(dialog()?.querySelector('[data-permission="x"]')).toBeNull();
    expect(dialog()?.querySelectorAll(".permission-strong")).toHaveLength(1);
    const text = dialog()?.textContent ?? "";
    expect(text).toContain("<div");
    expect(text).not.toContain("‮");
    expect(text).not.toContain("\u0000");
    expect(text.length).toBeLessThan(1500);
  });

  it("強い権限の枠は risk だけで決まる（名前や説明に似せても枠にならない）", async () => {
    await open(
      summary({
        description: t("extensions.permission.code.run", "ja"),
        permissions: [
          { permission: "python.spawn", risk: "normal", granted: false },
        ],
        new_permissions: ["python.spawn"],
      }),
    );
    expect(document.querySelector(".permission-strong")).toBeNull();
  });
});

describe("InstallDialog: 完了・失敗", () => {
  it("確認・完了の画面で導入できる（選択は OS のダイアログで、全部で 3 つ以内）", async () => {
    const seen = new Set<string>();
    const { flow } = await open(
      summary({ permissions: [], new_permissions: [] }),
    );
    const record = () => {
      for (const el of document.querySelectorAll("[data-screen]"))
        seen.add(el.getAttribute("data-screen") ?? "");
    };
    record();
    expect(seen).toEqual(new Set(["review"]));
    await flow.confirm();
    await tick();
    record();
    expect(seen).toEqual(new Set(["review", "done"]));
    expect(dialog()?.textContent).toContain("Acme Tool");
  });

  it("engine_mismatch は、必要な範囲と現在の版を出す", async () => {
    await open(summary(), {
      inspect: async () => {
        throw {
          code: "engine_mismatch",
          message: JSON.stringify({
            message: "x",
            required: ">=9.0.0",
            current: "1.2.3",
          }),
        };
      },
    });
    const text = dialog()?.textContent ?? "";
    expect(dialog()?.querySelector('[data-screen="failed"]')).not.toBeNull();
    expect(text).toContain(">=9.0.0");
    expect(text).toContain("1.2.3");
  });

  it("manifest_invalid は、位置つきで出す", async () => {
    await open(summary(), {
      inspect: async () => {
        throw {
          code: "manifest_invalid",
          message: JSON.stringify({
            message: "x",
            problems: [{ pointer: "/permissions/0", message: "未知の権限" }],
          }),
        };
      },
    });
    const text = dialog()?.textContent ?? "";
    expect(text).toContain("/permissions/0");
    expect(text).toContain("未知の権限");
  });

  it.each([
    "invalid_package",
    "id_reserved",
    "publisher_missing",
    "io_failed",
    "changed_since_inspect",
  ])("%s は、分類ごとの文言を出す", async (code) => {
    await open(summary(), {
      inspect: async () => {
        throw { code, message: JSON.stringify({ message: "m", id: "a.b" }) };
      },
    });
    const key = `extensions.install.failure.${code}` as MessageKey;
    const body = dialog()?.querySelector(".install-failure")?.textContent ?? "";
    expect(body).toContain(t(key).replace(/\{.*$/, "").slice(0, 6));
  });
});

describe("InstallDialog: 発行元の確認（R4・FR-008）", () => {
  const publisherBox = () =>
    document.querySelector<HTMLElement>(".publisher-confirm");
  const publisherCheck = () =>
    document.querySelector<HTMLInputElement>(
      ".publisher-confirm input[type=checkbox]",
    );
  const unknown = (over: Partial<PackageSummary> = {}) =>
    summary({ publisher_known: false, ...over });
  function check(on: boolean) {
    const box = publisherCheck();
    if (!box) throw new Error("チェックボックスが無い");
    box.checked = on;
    box.dispatchEvent(new Event("change", { bubbles: true }));
  }

  it("既知の発行元なら、警告の枠もチェックボックスも出ない", async () => {
    await open(summary({ publisher_known: true }));
    expect(publisherBox()).toBeNull();
    expect(publisherCheck()).toBeNull();
  });

  it("未知の発行元なら、警告の枠とチェックボックス（初期は未チェック）が出る", async () => {
    await open(unknown());
    expect(publisherBox()).not.toBeNull();
    expect(publisherBox()?.tagName).toBe("FIELDSET");
    expect(publisherBox()?.textContent).toContain(
      t("extensions.install.publisherConfirm", "ja"),
    );
    expect(publisherCheck()?.checked).toBe(false);
    expect(t("extensions.install.publisherConfirm", "ja")).toBe(
      "この発行元から導入することを確認しました",
    );
  });

  it("「確認済み」「公式」の語は出さない（日英）", async () => {
    await open(unknown());
    for (const language of ["ja", "en"] as const) {
      setLanguage(language);
      await tick();
      const text = dialog()?.textContent ?? "";
      expect(text).toContain(t("extensions.install.publisher", language));
      expect(text).not.toMatch(
        /確認済み|公式|verified|official|trusted publisher/i,
      );
    }
  });

  it("未チェックの間 [導入] は押せない。権限を選んでも押せない", async () => {
    await open(unknown());
    decide("project.read", "allow");
    decide("python.spawn", "allow");
    await tick();
    expect(confirmButton()?.disabled).toBe(true);
  });

  it("チェックしても、権限の選択が済むまで [導入] は押せない（代わりにならない）。そのことを文で示す", async () => {
    await open(unknown());
    check(true);
    await tick();
    expect(publisherCheck()?.checked).toBe(true);
    expect(confirmButton()?.disabled).toBe(true);
    decide("project.read", "allow");
    await tick();
    expect(confirmButton()?.disabled).toBe(true);
    for (const language of ["ja", "en"] as const) {
      setLanguage(language);
      await tick();
      expect(publisherBox()?.textContent).toContain(
        t("extensions.install.publisherNotConsent", language),
      );
    }
    expect(t("extensions.install.publisherNotConsent", "ja")).toContain("権限");
    decide("python.spawn", "deny");
    await tick();
    expect(confirmButton()?.disabled).toBe(false);
  });

  it("チェックを外すと、また押せなくなる", async () => {
    await open(unknown());
    decide("project.read", "allow");
    decide("python.spawn", "allow");
    check(true);
    await tick();
    expect(confirmButton()?.disabled).toBe(false);
    check(false);
    await tick();
    expect(confirmButton()?.disabled).toBe(true);
  });

  it("確認と権限の選択のあと [導入] すると、confirmed = true で install を呼ぶ", async () => {
    const { fake } = await open(unknown());
    check(true);
    decide("project.read", "allow");
    decide("python.spawn", "deny");
    await tick();
    confirmButton()?.click();
    await tick();
    expect(fake.calls.find((c) => c.name === "install")?.args[2]).toBe(true);
  });

  it("発行元なしは「不明な発行元」と出て、確認が要る", async () => {
    await open(unknown({ publisher: null }));
    expect(dialog()?.textContent).toContain(
      t("extensions.install.publisherUnknown", "ja"),
    );
    expect(t("extensions.install.publisherUnknown", "ja")).toBe("不明な発行元");
    expect(publisherCheck()).not.toBeNull();
  });

  it("発行元の確認の枠は、拡張機能の入力では偽装できない（固定の要素・固定の class）", async () => {
    await open(
      unknown({
        publisher: `<div class="publisher-confirm"><input type="checkbox"></div>`,
      }),
    );
    expect(document.querySelectorAll(".publisher-confirm")).toHaveLength(1);
    expect(document.querySelectorAll(".publisher-confirm input")).toHaveLength(
      1,
    );
  });

  it("publisher_unconfirmed の失敗は、分類ごとの文言を出す", async () => {
    await open(unknown(), {
      install: async () => {
        throw {
          code: "publisher_unconfirmed",
          message: JSON.stringify({ message: "x" }),
        };
      },
    });
    check(true);
    decide("project.read", "allow");
    decide("python.spawn", "allow");
    await tick();
    confirmButton()?.click();
    await tick();
    expect(dialog()?.querySelector(".install-failure")?.textContent).toContain(
      t("extensions.install.failure.publisher_unconfirmed", "ja"),
    );
  });
});

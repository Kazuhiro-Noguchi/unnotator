import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  createFakePort,
  type ExtensionsPort,
  type FakePort,
} from "../extensions/port";
import { openWithTrust } from "./open-flow";
import { createTrustStore, isRestricted, type TrustHost } from "./store";

const FOLDER = "/data/project";

/** 呼び出しの順序を、port の記録と同じ並びに残す偽のホスト。 */
function fakeHost(fake: FakePort, counts = new Map<string, number>()) {
  const listeners = new Set<() => void>();
  const log = (name: string, ...args: unknown[]) =>
    fake.calls.push({ name: `host.${name}`, args });
  const host: TrustHost = {
    setRestricted: (on) => log("setRestricted", on),
    deactivateAll: async () => {
      log("deactivateAll");
    },
    trigger: async (event) => {
      log("trigger", event);
    },
    blockedCounts: () => counts,
    onDidChangeBlocked: (listener) => {
      listeners.add(listener);
      return { dispose: () => void listeners.delete(listener) };
    },
  };
  return {
    host,
    setCounts(next: Map<string, number>) {
      counts = next;
      for (const l of [...listeners]) l();
    },
  };
}

function setup(
  over: Partial<ExtensionsPort> = {},
  status = { trusted: false, installed_count: 2 },
) {
  const fake = createFakePort({
    trustStatus: async () => status,
    ...over,
  });
  const h = fakeHost(fake);
  const onError = vi.fn();
  const store = createTrustStore({ port: fake.port, host: h.host, onError });
  const names = () => fake.calls.map((c) => c.name);
  return { fake, h, store, onError, names };
}

describe("TrustStore の状態遷移（data-model 3.1）", () => {
  it("導入ゼロ: unrestricted。聞かず、制限しない", async () => {
    const s = setup({}, { trusted: false, installed_count: 0 });
    await s.store.beforeOpen(FOLDER);
    expect(s.store.state().phase).toBe("unrestricted");
    expect(s.store.state().asking).toBe(false);
    expect(isRestricted(s.store.state())).toBe(false);
    expect(s.names()).toEqual(["trustStatus"]);
  });

  it("記録あり: trusted。制限しない", async () => {
    const s = setup({}, { trusted: true, installed_count: 3 });
    await s.store.beforeOpen(FOLDER);
    expect(s.store.state().phase).toBe("trusted");
    expect(isRestricted(s.store.state())).toBe(false);
    expect(s.names()).toEqual(["trustStatus"]);
  });

  it("記録なし・導入あり: undecided（制限中）で、選択を求める", async () => {
    const s = setup();
    await s.store.beforeOpen(FOLDER);
    expect(s.store.state()).toMatchObject({
      phase: "undecided",
      folder: FOLDER,
      asking: true,
    });
    expect(isRestricted(s.store.state())).toBe(true);
  });

  it("制限に入る順序: 判定 → python_set_policy(true) → 門 → deactivateAll", async () => {
    const s = setup();
    await s.store.beforeOpen(FOLDER);
    expect(s.names()).toEqual([
      "trustStatus",
      "pythonSetPolicy",
      "host.setRestricted",
      "host.deactivateAll",
    ]);
    expect(s.fake.calls[1]?.args).toEqual([true]);
    expect(s.fake.calls[2]?.args).toEqual([true]);
  });

  it("信頼する: 記録 → python_set_policy(false) → 門を開く → onStartup。trusted になる", async () => {
    const s = setup();
    await s.store.beforeOpen(FOLDER);
    s.fake.calls.length = 0;
    await s.store.trust();
    expect(s.names()).toEqual([
      "trustSet",
      "pythonSetPolicy",
      "host.setRestricted",
      "host.trigger",
    ]);
    expect(s.fake.calls[0]?.args).toEqual([FOLDER, true]);
    expect(s.fake.calls[1]?.args).toEqual([false]);
    expect(s.fake.calls[2]?.args).toEqual([false]);
    expect(s.fake.calls[3]?.args).toEqual(["onStartup"]);
    expect(s.store.state()).toMatchObject({ phase: "trusted", asking: false });
  });

  it("記録が書けなければ、制限のまま（門も Python の方針も戻さない）", async () => {
    const s = setup({
      trustSet: async () => {
        throw new Error("disk full");
      },
    });
    await s.store.beforeOpen(FOLDER);
    s.fake.calls.length = 0;
    await expect(s.store.trust()).resolves.toBe(false);
    expect(s.names()).toEqual(["trustSet"]);
    expect(isRestricted(s.store.state())).toBe(true);
    expect(s.onError).toHaveBeenCalledTimes(1);
  });

  it("制限モードで開く（既定）: chosen。制限のまま、聞くのをやめる", async () => {
    const s = setup();
    await s.store.beforeOpen(FOLDER);
    s.store.dismiss();
    expect(s.store.state()).toMatchObject({ phase: "chosen", asking: false });
    expect(isRestricted(s.store.state())).toBe(true);
  });

  it("chosen から、選択を開き直して信頼できる", async () => {
    const s = setup();
    await s.store.beforeOpen(FOLDER);
    s.store.dismiss();
    s.store.openChooser();
    expect(s.store.state().asking).toBe(true);
    await s.store.trust();
    expect(s.store.state().phase).toBe("trusted");
  });

  it("chosen で選択を開いて閉じても、chosen のまま", async () => {
    const s = setup();
    await s.store.beforeOpen(FOLDER);
    s.store.dismiss();
    s.store.openChooser();
    s.store.dismiss();
    expect(s.store.state()).toMatchObject({ phase: "chosen", asking: false });
  });

  it("信頼の記録が読めない（trust_status が失敗）: 制限のまま聞く", async () => {
    const s = setup({
      trustStatus: async () => {
        throw new Error("unreadable");
      },
    });
    await s.store.beforeOpen(FOLDER);
    expect(s.store.state().phase).toBe("undecided");
    expect(s.names()).toContain("pythonSetPolicy");
    expect(s.onError).toHaveBeenCalledTimes(1);
  });

  it("python_set_policy(true) が失敗しても、門は入れる。失敗は投げる（開く処理を止めるため）", async () => {
    const s = setup({
      pythonSetPolicy: async () => {
        throw new Error("ipc");
      },
    });
    await expect(s.store.beforeOpen(FOLDER)).rejects.toThrow("ipc");
    expect(s.names()).toContain("host.setRestricted");
    expect(isRestricted(s.store.state())).toBe(true);
  });

  it("プロジェクトを閉じる: 制限を解いて none に戻り、閉じた通知が出る", async () => {
    const s = setup();
    const closed = vi.fn();
    s.store.onClosed(closed);
    await s.store.beforeOpen(FOLDER);
    s.fake.calls.length = 0;
    await s.store.close();
    expect(s.store.state()).toMatchObject({ phase: "none", folder: null });
    expect(s.names()).toEqual(["pythonSetPolicy", "host.setRestricted"]);
    expect(s.fake.calls[0]?.args).toEqual([false]);
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("プロジェクトを開いていない間は制限しない（初期状態）", () => {
    const s = setup();
    expect(s.store.state().phase).toBe("none");
    expect(isRestricted(s.store.state())).toBe(false);
  });

  it("閉じるときに制限を解けなかったら、次に開くときに解き直す", async () => {
    let failRelease = true;
    let trusted = false;
    const s = setup({
      trustStatus: async () => ({ trusted, installed_count: 1 }),
      pythonSetPolicy: async (deny) => {
        if (!deny && failRelease) throw new Error("ipc");
      },
    });
    await s.store.beforeOpen(FOLDER);
    await s.store.close();
    expect(s.store.state().phase).toBe("none");
    failRelease = false;
    trusted = true;
    s.fake.calls.length = 0;
    await s.store.beforeOpen(FOLDER);
    const policy = s.fake.calls.find((c) => c.name === "pythonSetPolicy");
    expect(policy?.args).toEqual([false]);
    expect(s.store.state().phase).toBe("trusted");
  });
});

describe("導入ゼロで開いたあとの、初めての導入", () => {
  it("導入数が 0 → 1 になったとき、開いているプロジェクトの信頼をその場で聞く（聞く前は制限中）", async () => {
    let count = 0;
    const s = setup({
      trustStatus: async () => ({ trusted: false, installed_count: count }),
    });
    await s.store.beforeOpen(FOLDER);
    expect(s.store.state().phase).toBe("unrestricted");
    count = 1;
    s.fake.calls.length = 0;
    s.fake.emit("extensionsChanged", { reason: "install" });
    await vi.waitFor(() => expect(s.store.state().phase).toBe("undecided"));
    expect(s.store.state().asking).toBe(true);
    expect(s.names()).toEqual([
      "trustStatus",
      "pythonSetPolicy",
      "host.setRestricted",
      "host.deactivateAll",
    ]);
  });

  it("導入しても、すでに記録のあるフォルダなら trusted のまま聞かない", async () => {
    let count = 0;
    const s = setup({
      trustStatus: async () => ({ trusted: true, installed_count: count }),
    });
    await s.store.beforeOpen(FOLDER);
    count = 1;
    s.fake.emit("extensionsChanged", { reason: "install" });
    await vi.waitFor(() => expect(s.store.state().phase).toBe("trusted"));
    expect(isRestricted(s.store.state())).toBe(false);
  });

  it("プロジェクトを開いていない間の通知では、何もしない", async () => {
    const s = setup();
    s.fake.emit("extensionsChanged", { reason: "install" });
    await new Promise((r) => setTimeout(r, 0));
    expect(s.fake.calls).toEqual([]);
  });
});

describe("信頼の取り消し", () => {
  it("開いているフォルダを取り消すと、すぐ制限に入る（chosen）", async () => {
    let trusted = true;
    const s = setup({
      trustStatus: async () => ({ trusted, installed_count: 2 }),
      trustSet: async (_f, value) => {
        trusted = value;
      },
    });
    await s.store.beforeOpen(FOLDER);
    expect(s.store.state().phase).toBe("trusted");
    s.fake.calls.length = 0;
    await s.store.revoke("/canonical/project");
    expect(s.names()).toEqual([
      "trustSet",
      "trustStatus",
      "pythonSetPolicy",
      "host.setRestricted",
      "host.deactivateAll",
    ]);
    expect(s.fake.calls[0]?.args).toEqual(["/canonical/project", false]);
    expect(s.store.state()).toMatchObject({ phase: "chosen", asking: false });
  });

  it("開いていない別のフォルダの取り消しは、制限に入らない", async () => {
    const s = setup(
      { trustSet: async () => {} },
      { trusted: true, installed_count: 2 },
    );
    await s.store.beforeOpen(FOLDER);
    s.fake.calls.length = 0;
    await s.store.revoke("/other");
    expect(s.names()).toEqual(["trustSet", "trustStatus"]);
    expect(s.store.state().phase).toBe("trusted");
  });

  it("プロジェクトを開いていなければ、記録を消すだけ", async () => {
    const s = setup();
    await s.store.revoke("/other");
    expect(s.names()).toEqual(["trustSet"]);
  });

  it("記録を消せなければ、状態は変えず、失敗を投げる", async () => {
    const s = setup(
      {
        trustSet: async () => {
          throw new Error("io");
        },
      },
      { trusted: true, installed_count: 2 },
    );
    await s.store.beforeOpen(FOLDER);
    await expect(s.store.revoke(FOLDER)).rejects.toThrow("io");
    expect(s.store.state().phase).toBe("trusted");
  });
});

describe("止めた起動の件数", () => {
  it("ホストの件数を状態に映す", async () => {
    const s = setup();
    await s.store.beforeOpen(FOLDER);
    s.h.setCounts(new Map([["acme.a", 2]]));
    expect(s.store.state().blocked.get("acme.a")).toBe(2);
  });
});

describe("呼び出しの順序: 信頼の判定と制限の準備は、projectOpen より前", () => {
  it("未信頼のフォルダ: 判定 → 制限の準備 → projectOpen", async () => {
    const s = setup();
    await openWithTrust({
      trust: s.store,
      folder: FOLDER,
      open: async () => {
        s.fake.calls.push({ name: "projectOpen", args: [FOLDER] });
      },
    });
    expect(s.names()).toEqual([
      "trustStatus",
      "pythonSetPolicy",
      "host.setRestricted",
      "host.deactivateAll",
      "projectOpen",
    ]);
  });

  it("信頼済みのフォルダでも、判定が projectOpen より前", async () => {
    const s = setup({}, { trusted: true, installed_count: 1 });
    await openWithTrust({
      trust: s.store,
      folder: FOLDER,
      open: async () => {
        s.fake.calls.push({ name: "projectOpen", args: [FOLDER] });
      },
    });
    expect(s.names()).toEqual(["trustStatus", "projectOpen"]);
  });

  it("制限の準備に失敗したら、projectOpen を呼ばない", async () => {
    const s = setup({
      pythonSetPolicy: async () => {
        throw new Error("ipc");
      },
    });
    const open = vi.fn();
    await expect(
      openWithTrust({ trust: s.store, folder: FOLDER, open }),
    ).rejects.toThrow("ipc");
    expect(open).not.toHaveBeenCalled();
  });

  it("projectOpen が失敗したら、制限を解いて none に戻す", async () => {
    const s = setup();
    await expect(
      openWithTrust({
        trust: s.store,
        folder: FOLDER,
        open: async () => {
          throw new Error("open failed");
        },
      }),
    ).rejects.toThrow("open failed");
    expect(s.store.state().phase).toBe("none");
  });
});

describe("python_set_policy を呼ぶのは src/shell/trust/ の 1 か所だけ", () => {
  it("trust/ の中で、store.ts 以外のコードは pythonSetPolicy を呼ばない", () => {
    const dir = fileURLToPath(new URL(".", import.meta.url));
    const callers = readdirSync(dir)
      .filter((f) => /\.(ts|tsx)$/.test(f) && !/\.test\./.test(f))
      .filter((f) =>
        readFileSync(join(dir, f), "utf8").includes("pythonSetPolicy"),
      );
    expect(callers).toEqual(["store.ts"]);
    const body = readFileSync(join(dir, "store.ts"), "utf8");
    const sites = body
      .split("\n")
      .filter(
        (l) => l.includes("pythonSetPolicy(") && !l.trim().startsWith("//"),
      );
    expect(sites).toHaveLength(1);
  });

  it("src/ のほかの場所（port.ts と、テストを除く）から pythonSetPolicy を呼ばない", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "ipc") walk(path);
        } else if (
          /\.(ts|tsx)$/.test(entry.name) &&
          !/\.test\./.test(entry.name) &&
          readFileSync(path, "utf8").includes("pythonSetPolicy")
        ) {
          hits.push(path.slice(root.length).replaceAll("\\", "/"));
        }
      }
    };
    walk(root);
    expect(hits.sort()).toEqual([
      "shell/extensions/port.ts",
      "shell/trust/store.ts",
    ]);
  });
});

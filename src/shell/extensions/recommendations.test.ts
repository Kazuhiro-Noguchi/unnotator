import { describe, expect, it } from "vitest";
import type { ExtensionCheck } from "../../ipc";
import { createFakePort, type ExtensionsPort } from "./port";
import { createRecommendationStore } from "./recommendations";
import type { ExtensionRow } from "./store";

type Installed = Pick<
  ExtensionRow,
  "id" | "version" | "status" | "disabledReason"
>;

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

const check = (over: Partial<ExtensionCheck> = {}): ExtensionCheck => ({
  missing: [],
  version_mismatch: [],
  warnings: [],
  ...over,
});

function installed(
  id: string,
  status: ExtensionRow["status"] = "enabled",
  version = "1.0.0",
): Installed {
  return {
    id,
    version,
    status,
    disabledReason: status === "disabled" ? "user_disabled" : null,
  };
}

function setup(
  over: Partial<ExtensionsPort> = {},
  state: { folder: string | null; rows: Installed[] } = {
    folder: "/p/one",
    rows: [],
  },
) {
  const fake = createFakePort({
    checkRecommended: async () => check(),
    ...over,
  });
  const store = createRecommendationStore({
    port: fake.port,
    folder: () => state.folder,
    installed: () => state.rows,
  });
  const names = () => fake.calls.map((c) => c.name);
  return { fake, store, state, names };
}

describe("RecommendationStore: 突き合わせ", () => {
  it("missing は missing、version_mismatch は version_mismatch、導入済みで無効のものは disabled になる", async () => {
    const s = setup(
      {
        checkRecommended: async () =>
          check({
            missing: [
              { id: "a.missing", version: "^1.0.0" },
              { id: "b.off", version: ">=2.0.0" },
            ],
            version_mismatch: [
              { id: "c.old", required: "^3.0.0", installed: "2.0.0" },
            ],
          }),
      },
      {
        folder: "/p/one",
        rows: [installed("b.off", "disabled"), installed("c.old")],
      },
    );
    await s.store.refresh();
    expect(s.store.items()).toEqual([
      { id: "a.missing", range: "^1.0.0", kind: "missing", dismissed: false },
      { id: "b.off", range: ">=2.0.0", kind: "disabled", dismissed: false },
      {
        id: "c.old",
        range: "^3.0.0",
        kind: "version_mismatch",
        dismissed: false,
      },
    ]);
    expect(s.store.phase()).toBe("ready");
  });

  it("extensions_check には、無効なものを除いた導入済みを渡す（無効なものは missing として返る）", async () => {
    const s = setup(
      {},
      {
        folder: "/p/one",
        rows: [
          installed("a.on", "enabled", "1.2.3"),
          installed("b.off", "disabled", "2.0.0"),
          installed("c.bad", "problem", "0.1.0"),
        ],
      },
    );
    await s.store.refresh();
    expect(
      s.fake.calls.find((c) => c.name === "checkRecommended")?.args,
    ).toEqual([
      [
        { id: "a.on", version: "1.2.3" },
        { id: "c.bad", version: "0.1.0" },
      ],
    ]);
  });

  it("推奨が満たされている（何も返らない）・extensions.json が無いときは、空で ready", async () => {
    const s = setup();
    await s.store.refresh();
    expect(s.store.items()).toEqual([]);
    expect(s.store.dismissedCount()).toBe(0);
    expect(s.store.phase()).toBe("ready");
  });

  it("プロジェクトを開いていない（フォルダが null）ときは、何も呼ばず空", async () => {
    const s = setup({}, { folder: null, rows: [] });
    await s.store.refresh();
    expect(s.store.items()).toEqual([]);
    expect(s.store.phase()).toBe("idle");
    expect(s.names()).toEqual([]);
  });

  it("id・範囲は拡張機能の入力（extensions.json）なので、sanitizeText を通す", async () => {
    const s = setup({
      checkRecommended: async () =>
        check({
          missing: [{ id: `x.y\u0000‮${"a".repeat(300)}`, version: "^1\u0007" }],
        }),
    });
    await s.store.refresh();
    const item = s.store.items()[0];
    expect(item?.id).not.toContain("\u0000");
    expect(item?.id).not.toContain("‮");
    expect(item?.id.length).toBeLessThanOrEqual(128);
    expect(item?.range).toBe("^1");
  });
});

describe("RecommendationStore: 読めないとき", () => {
  it("warnings があるとき「読めませんでした」の状態になり、項目は空", async () => {
    const s = setup({
      checkRecommended: async () =>
        check({
          missing: [{ id: "a.b", version: "*" }],
          warnings: [{ why: "extensions.json is not valid JSON" }],
        }),
    });
    await s.store.refresh();
    expect(s.store.phase()).toBe("unreadable");
    expect(s.store.items()).toEqual([]);
  });

  it("extensions_check が失敗したときも「読めませんでした」で、投げない", async () => {
    const s = setup({
      checkRecommended: async () => {
        throw new Error("boom");
      },
    });
    await s.store.refresh();
    expect(s.store.phase()).toBe("unreadable");
  });

  it("直ったら、次の読み直しで ready に戻る", async () => {
    let broken = true;
    const s = setup({
      checkRecommended: async () =>
        broken
          ? check({ warnings: [{ why: "x" }] })
          : check({ missing: [{ id: "a.b", version: "*" }] }),
    });
    await s.store.refresh();
    broken = false;
    await s.store.refresh();
    expect(s.store.phase()).toBe("ready");
    expect(s.store.items()).toHaveLength(1);
  });
});

describe("RecommendationStore: 閉じる・戻す", () => {
  const two = (): Partial<ExtensionsPort> => ({
    checkRecommended: async () =>
      check({
        missing: [
          { id: "a.one", version: "*" },
          { id: "b.two", version: "*" },
        ],
      }),
  });

  it("閉じた記録（recommendationsDismissed(folder)）にあるものは、items から外れ、dismissedCount に数える", async () => {
    const s = setup({
      ...two(),
      recommendationsDismissed: async () => ["a.one"],
    });
    await s.store.refresh();
    expect(s.store.items().map((i) => i.id)).toEqual(["b.two"]);
    expect(s.store.dismissedCount()).toBe(1);
    expect(
      s.fake.calls.find((c) => c.name === "recommendationsDismissed")?.args,
    ).toEqual(["/p/one"]);
  });

  it("dismiss(id) は記録して、その行を外す。推奨そのものは消えない", async () => {
    const s = setup(two());
    await s.store.refresh();
    await s.store.dismiss("a.one");
    expect(
      s.fake.calls.find((c) => c.name === "recommendationsDismiss")?.args,
    ).toEqual(["/p/one", "a.one", true]);
    expect(s.store.items().map((i) => i.id)).toEqual(["b.two"]);
    expect(s.store.dismissedCount()).toBe(1);
  });

  it("restoreDismissed()（「推奨を表示」）は、閉じたものをすべて記録から外して戻す", async () => {
    let dismissed = ["a.one", "b.two"];
    const s = setup({
      ...two(),
      recommendationsDismissed: async () => dismissed,
      recommendationsDismiss: async (_folder, id, on) => {
        dismissed = on ? [...dismissed, id] : dismissed.filter((d) => d !== id);
      },
    });
    await s.store.refresh();
    expect(s.store.items()).toEqual([]);
    await s.store.restoreDismissed();
    const calls = s.fake.calls.filter(
      (c) => c.name === "recommendationsDismiss",
    );
    expect(calls.map((c) => c.args)).toEqual([
      ["/p/one", "a.one", false],
      ["/p/one", "b.two", false],
    ]);
    expect(s.store.items().map((i) => i.id)).toEqual(["a.one", "b.two"]);
    expect(s.store.dismissedCount()).toBe(0);
  });

  it("閉じた記録が読めなくても、案内は出す（全部を閉じていないものとして扱う）", async () => {
    const s = setup({
      ...two(),
      recommendationsDismissed: async () => {
        throw new Error("boom");
      },
    });
    await s.store.refresh();
    expect(s.store.phase()).toBe("ready");
    expect(s.store.items()).toHaveLength(2);
  });

  it("記録に失敗したら、行は残る（外さない）", async () => {
    const s = setup({
      ...two(),
      recommendationsDismiss: async () => {
        throw new Error("boom");
      },
    });
    await s.store.refresh();
    await s.store.dismiss("a.one");
    expect(s.store.items()).toHaveLength(2);
  });

  it("閉じた記録は、フォルダごとに読む", async () => {
    const s = setup({
      ...two(),
      recommendationsDismissed: async (folder) =>
        folder === "/p/one" ? ["a.one"] : [],
    });
    await s.store.refresh();
    expect(s.store.items()).toHaveLength(1);
    s.state.folder = "/p/two";
    await s.store.refresh();
    expect(s.store.items()).toHaveLength(2);
  });
});

describe("RecommendationStore: 読み直し", () => {
  it("フォルダを閉じたら（null）、案内は空に戻る", async () => {
    const s = setup({
      checkRecommended: async () =>
        check({ missing: [{ id: "a.b", version: "*" }] }),
    });
    await s.store.refresh();
    expect(s.store.items()).toHaveLength(1);
    s.state.folder = null;
    await s.store.refresh();
    expect(s.store.items()).toEqual([]);
    expect(s.store.phase()).toBe("idle");
  });

  it("古い読み込みの結果は、新しい読み込みのあとに届いても捨てる", async () => {
    const resolvers: ((value: ExtensionCheck) => void)[] = [];
    const s = setup({
      checkRecommended: () =>
        new Promise<ExtensionCheck>((resolve) => resolvers.push(resolve)),
    });
    const first = s.store.refresh();
    await flush();
    s.state.folder = "/p/two";
    const second = s.store.refresh();
    await flush();
    resolvers[1]?.(check({ missing: [{ id: "new.one", version: "*" }] }));
    await second;
    resolvers[0]?.(check({ missing: [{ id: "old.one", version: "*" }] }));
    await first;
    expect(s.store.items().map((i) => i.id)).toEqual(["new.one"]);
  });

  it("dispose のあとは、結果を反映しない", async () => {
    let resolve: ((value: ExtensionCheck) => void) | undefined;
    const s = setup({
      checkRecommended: () =>
        new Promise<ExtensionCheck>((r) => {
          resolve = r;
        }),
    });
    const pending = s.store.refresh();
    s.store.dispose();
    await flush();
    resolve?.(check({ missing: [{ id: "a.b", version: "*" }] }));
    await pending;
    expect(s.store.items()).toEqual([]);
  });
});

describe("RecommendationStore: 自動では何もしない（SC-004）", () => {
  it("読み込み・閉じる・戻すで呼ぶ port の関数は、推奨の読み書きだけ（install・setEnabled・consent・remove を呼ばない）", async () => {
    const s = setup(
      {
        checkRecommended: async () =>
          check({
            missing: [{ id: "a.one", version: "*" }],
            version_mismatch: [
              { id: "c.old", required: "^2", installed: "1.0.0" },
            ],
          }),
      },
      {
        folder: "/p/one",
        rows: [installed("c.old"), installed("d.off", "disabled")],
      },
    );
    await s.store.refresh();
    await s.store.dismiss("a.one");
    await s.store.restoreDismissed();
    const allowed = new Set([
      "checkRecommended",
      "recommendationsDismissed",
      "recommendationsDismiss",
    ]);
    expect(s.names().filter((n) => !allowed.has(n))).toEqual([]);
  });
});

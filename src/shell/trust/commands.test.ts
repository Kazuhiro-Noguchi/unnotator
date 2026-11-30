import { describe, expect, it } from "vitest";
import { createCommandRegistry } from "../commands/registry";
import { createFakePort } from "../extensions/port";
import { makeProblemSink } from "../testing/fakes";
import { createContext } from "../when/context";
import { declareTrustCommands, provideTrustCommands } from "./commands";
import { createTrustStore } from "./store";

describe("core.trust.choose", () => {
  it("制限中に実行すると、信頼の選択が開く", async () => {
    const fake = createFakePort({
      trustStatus: async () => ({ trusted: false, installed_count: 1 }),
    });
    const store = createTrustStore({
      port: fake.port,
      host: {
        setRestricted: () => {},
        deactivateAll: async () => {},
        trigger: async () => {},
        blockedCounts: () => new Map(),
        onDidChangeBlocked: () => ({ dispose() {} }),
      },
    });
    const registry = createCommandRegistry({
      ctx: createContext(),
      report: makeProblemSink().sink,
      notify: () => {},
    });
    declareTrustCommands(registry);
    provideTrustCommands(registry, store);
    await store.beforeOpen("/p");
    store.dismiss();
    expect(store.state().asking).toBe(false);
    const result = await registry.execute("core.trust.choose");
    expect(result.ok).toBe(true);
    expect(store.state().asking).toBe(true);
  });
});

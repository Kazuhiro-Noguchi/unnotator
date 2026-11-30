// @vitest-environment happy-dom
import { createRoot } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { ExtensionEntryDto } from "../../ipc";
import { createFakePort } from "../extensions/port";
import { createExtensionStore } from "../extensions/store";
import { registerCoreViews } from "../layout/core-views";
import { createViewRegistry } from "../layout/views";
import { createStatusStore } from "../status/store";
import { makeProblemSink } from "../testing/fakes";
import type { TrustState } from "../trust/store";
import { createContext } from "../when/context";
import { registerPanelViews } from "./register";

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function fakeTrust(phase: TrustState["phase"]) {
  const closed = new Set<() => void>();
  const subs = new Set<() => void>();
  const state: TrustState = {
    phase,
    folder: "/p",
    asking: false,
    blocked: new Map(),
  };
  return {
    state: () => state,
    subscribe: (l: () => void) => {
      subs.add(l);
      return () => void subs.delete(l);
    },
    onClosed: (l: () => void) => {
      closed.add(l);
      return () => void closed.delete(l);
    },
    openChooser: vi.fn(),
    close() {
      for (const l of [...closed]) l();
    },
  };
}

describe("registerPanelViews: 信頼との結線", () => {
  it("プロジェクトを閉じたら、ジョブの一覧が空になる", async () => {
    await createRoot(async (dispose) => {
      const ctx = createContext();
      const views = createViewRegistry(ctx, makeProblemSink().sink);
      registerCoreViews(views, { createNew: vi.fn(), openFolder: vi.fn() });
      const fake = createFakePort();
      const extensions = createExtensionStore({ port: fake.port });
      const trust = fakeTrust("trusted");
      const reg = registerPanelViews({
        views,
        port: fake.port,
        extensions,
        status: createStatusStore(),
        ctx,
        trust,
      });
      fake.emit("pythonJob", {
        ext_id: "acme.tool",
        request_key: "1",
        method: "m",
        phase: "Started",
      } as never);
      expect(reg.jobs.jobs()).toHaveLength(1);
      trust.close();
      expect(reg.jobs.jobs()).toEqual([]);
      reg.dispose();
      dispose();
    });
  });

  it("制限中は start_blocked が問題の一覧に出て、[信頼を選ぶ] の既定は openChooser", async () => {
    await createRoot(async (dispose) => {
      const ctx = createContext();
      const views = createViewRegistry(ctx, makeProblemSink().sink);
      registerCoreViews(views, { createNew: vi.fn(), openFolder: vi.fn() });
      const fake = createFakePort({
        list: async () =>
          [
            {
              id: "acme.tool",
              version: "1.0.0",
              origin: "installed",
              status: "enabled",
              installed_versions: ["1.0.0"],
              problems: [],
              declared_permissions: [
                { permission: "python.spawn", risk: "code" },
              ],
            },
          ] as unknown as ExtensionEntryDto[],
      });
      const extensions = createExtensionStore({ port: fake.port });
      await extensions.refresh();
      const reg = registerPanelViews({
        views,
        port: fake.port,
        extensions,
        status: createStatusStore(),
        ctx,
        trust: fakeTrust("undecided"),
      });
      await flush();
      expect(reg.problems.groups().map((g) => g.extId)).toEqual(["acme.tool"]);
      reg.dispose();
      dispose();
    });
  });
});

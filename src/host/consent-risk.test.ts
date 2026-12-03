import { describe, expect, it } from "vitest";
import { withRisk } from "./consent-risk";

describe("実行時の同意ダイアログへ渡す risk", () => {
  it("python.spawn は、強い権限（code）として渡す", () => {
    const prompt = withRisk({
      extId: "a.b",
      name: "A",
      permissions: [{ permission: "python.spawn", warning: true }],
    });
    expect(prompt.permissions).toEqual([
      { permission: "python.spawn", warning: true, risk: "code" },
    ]);
  });

  it("warning が真のほかの権限は network、偽なら normal", () => {
    const prompt = withRisk({
      extId: "a.b",
      name: "A",
      permissions: [
        { permission: "network.fetch", warning: true },
        { permission: "project.read", warning: false },
      ],
    });
    expect(prompt.permissions.map((p) => p.risk)).toEqual([
      "network",
      "normal",
    ]);
  });

  it("extId・name は変えない", () => {
    const prompt = withRisk({ extId: "a.b", name: "A", permissions: [] });
    expect(prompt).toEqual({ extId: "a.b", name: "A", permissions: [] });
  });
});

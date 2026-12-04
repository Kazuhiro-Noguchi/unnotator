// porter（書き出し・取り込みの形式）の一覧（specs/012-import-export/data-model.md の PorterEntry。FR-006・FR-007）。
// 実装は T019（`src/shell/transfer/porters.ts`）。`src/ipc/bindings.ts` に `porters` が入るまでは、入力の型をここで仮に定める。
import { describe, expect, it, vi } from "vitest";
import type { PorterDto_Deserialize } from "../../ipc/bindings";
import {
  type CanRender,
  createPorterList,
  type PorterEntry as Entry,
  type PorterSource,
} from "./porters";

type PorterDecl = PorterDto_Deserialize;
type Source = PorterSource;
type PorterEntry = Entry;

const csv = (extra: Partial<PorterDecl> = {}): PorterDecl => ({
  kind: "export",
  id: "csv",
  title: "CSV",
  file_extensions: [".csv"],
  output: "file",
  target: "annotations",
  includes_relations: false,
  includes_groups: false,
  ...extra,
});

const ext = (id: string, porters: PorterDecl[], extra: Partial<Source> = {}) =>
  ({
    id,
    status: "enabled",
    porters,
    ...extra,
  }) satisfies Source;

function setup(
  initial: Source[],
  granted: string[] = ["fs.export", "fs.import"],
  canRender?: CanRender,
) {
  let current = initial;
  const list = createPorterList({
    canRender,
    list: async () => current,
    granted: async (_extId: string, permission: string) =>
      granted.includes(permission),
  });
  return {
    list,
    set(next: Source[]) {
      current = next;
    },
    entries: () => list.entries() as readonly PorterEntry[],
  };
}

describe("porter の一覧", () => {
  it("有効な拡張機能の porter が、<拡張機能 ID>/<porter の id> を key にして並ぶ", async () => {
    const t = setup([
      ext("com.example.a", [csv(), csv({ kind: "import", id: "csv-in" })]),
    ]);
    await t.list.refresh();
    expect(t.entries().map((e) => [e.key, e.kind])).toEqual([
      ["com.example.a/csv", "export"],
      ["com.example.a/csv-in", "import"],
    ]);
    expect(t.entries()[0]).toMatchObject({
      extId: "com.example.a",
      fileExtensions: [".csv"],
      output: "file",
      includesRelations: false,
      includesGroups: false,
      title: "CSV",
      extName: "com.example.a",
      optionsSchema: null,
      usable: { ok: true },
    });
  });

  it("無効な拡張機能・porter を持たない拡張機能は出ない", async () => {
    const t = setup([
      ext("a", [csv()], { status: "disabled" }),
      ext("b", []),
      ext("c", [csv()]),
    ]);
    await t.list.refresh();
    expect(t.entries().map((e) => e.key)).toEqual(["c/csv"]);
  });

  it("有効化・導入・削除・無効化に追従する（FR-006）", async () => {
    const t = setup([ext("a", [csv()], { status: "disabled" })]);
    await t.list.refresh();
    expect(t.entries()).toHaveLength(0);
    t.set([ext("a", [csv()])]);
    await t.list.refresh();
    expect(t.entries().map((e) => e.key)).toEqual(["a/csv"]);
    t.set([ext("a", [csv()]), ext("b", [csv({ id: "json" })])]);
    await t.list.refresh();
    expect(t.entries().map((e) => e.key)).toEqual(["a/csv", "b/json"]);
    t.set([ext("b", [csv({ id: "json" })])]);
    await t.list.refresh();
    expect(t.entries().map((e) => e.key)).toEqual(["b/json"]);
    t.set([]);
    await t.list.refresh();
    expect(t.entries()).toHaveLength(0);
  });

  it("変わったときだけ購読者へ知らせる。購読の解除後は呼ばない", async () => {
    const t = setup([ext("a", [csv()])]);
    const listener = vi.fn();
    const off = t.list.subscribe(listener);
    await t.list.refresh();
    expect(listener).toHaveBeenCalledTimes(1);
    await t.list.refresh();
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    t.set([]);
    await t.list.refresh();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("拡張機能名・porter の表示名は、制御文字と双方向制御文字を除いて、HTML として解釈しない", async () => {
    const t = setup([
      ext("a", [csv({ title: "<b>CSV</b>\u0007‮" })], {
        display_name: "名前\u0000<i>x</i>",
      }),
    ]);
    await t.list.refresh();
    const [entry] = t.entries();
    expect(entry?.extName).toBe("名前<i>x</i>");
    expect(entry?.title).toBe("<b>CSV</b>");
  });

  it("書き出しは fs.export、取り込みは fs.import が無ければ usable = false（理由つき）", async () => {
    const t = setup(
      [ext("a", [csv(), csv({ kind: "import", id: "in" })])],
      ["fs.import"],
    );
    await t.list.refresh();
    const [out, inn] = t.entries();
    expect(out?.usable.ok).toBe(false);
    if (out && !out.usable.ok) expect(out.usable.reason).toContain("fs.export");
    expect(inn?.usable).toEqual({ ok: true });
  });

  it("optionsSchema が描ける範囲なら usable。そのまま持つ", async () => {
    const schema = {
      type: "object",
      properties: { pretty: { type: "boolean", default: true } },
    };
    const t = setup([
      ext("a", [csv({ options_schema: JSON.stringify(schema) })]),
    ]);
    await t.list.refresh();
    expect(t.entries()[0]?.optionsSchema).toEqual(schema);
    expect(t.entries()[0]?.usable).toEqual({ ok: true });
  });

  it("フォームが描けない optionsSchema は usable = false。理由に項目名を出し、他の porter は使える（FR-017）", async () => {
    const canRender: CanRender = (schema) => {
      const props = (schema.properties ?? {}) as Record<string, unknown>;
      return "mode" in props
        ? { ok: false, reason: "unsupported: mode" }
        : { ok: true };
    };
    const t = setup(
      [
        ext("a", [
          csv({
            options_schema: JSON.stringify({
              type: "object",
              properties: { mode: { $ref: "#/$defs/mode" } },
            }),
          }),
          csv({ id: "plain" }),
        ]),
      ],
      undefined,
      canRender,
    );
    await t.list.refresh();
    const [bad, good] = t.entries();
    expect(bad?.usable.ok).toBe(false);
    if (bad && !bad.usable.ok) expect(bad.usable.reason).toContain("mode");
    expect(good?.usable).toEqual({ ok: true });
  });

  it("optionsSchema の JSON が壊れていれば usable = false", async () => {
    const t = setup([ext("a", [csv({ options_schema: "{oops" })])]);
    await t.list.refresh();
    expect(t.entries()[0]?.usable.ok).toBe(false);
    expect(t.entries()[0]?.optionsSchema).toBeNull();
  });

  it("annotationTypes を省略した porter は、省略のまま持つ（= すべて対応）", async () => {
    const t = setup([
      ext("a", [csv(), csv({ id: "box", annotation_types: ["rect"] })]),
    ]);
    await t.list.refresh();
    const [all, box] = t.entries();
    expect(all?.annotationTypes).toBeUndefined();
    expect(box?.annotationTypes).toEqual(["rect"]);
  });
  it("target を持つ。アセットの porter は mediaTypes も持つ（省略 = すべて）", async () => {
    const t = setup([
      ext("a", [
        csv({ kind: "import", id: "plain" }),
        csv({
          kind: "import",
          id: "img",
          target: "assets",
          media_types: ["com.example.m/image"],
        }),
        csv({ kind: "import", id: "any", target: "assets" }),
      ]),
    ]);
    await t.list.refresh();
    const [plain, img, any] = t.entries();
    expect(plain?.target).toBe("annotations");
    expect(img?.target).toBe("assets");
    expect(img?.mediaTypes).toEqual(["com.example.m/image"]);
    expect(any?.target).toBe("assets");
    expect(any?.mediaTypes).toBeUndefined();
  });

  it("アセットを追加する取り込みは、fs.import に加えて assets.write が要る（理由つき）", async () => {
    const decl = csv({ kind: "import", id: "img", target: "assets" });
    const without = setup([ext("a", [decl])], ["fs.import"]);
    await without.list.refresh();
    const entry = without.entries()[0];
    expect(entry?.usable.ok).toBe(false);
    if (entry && !entry.usable.ok) {
      expect(entry.usable.reason).toContain("assets.write");
    }
    const withBoth = setup([ext("a", [decl])], ["fs.import", "assets.write"]);
    await withBoth.list.refresh();
    expect(withBoth.entries()[0]?.usable).toEqual({ ok: true });
  });

  it("アノテーションの取り込みは、assets.write が無くても使える", async () => {
    const t = setup(
      [ext("a", [csv({ kind: "import", id: "in" })])],
      ["fs.import"],
    );
    await t.list.refresh();
    expect(t.entries()[0]?.usable).toEqual({ ok: true });
  });
});

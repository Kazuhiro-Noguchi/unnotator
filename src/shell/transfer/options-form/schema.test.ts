// optionsSchema の判定・検査・既定値の補完の試験（T047。research.md R4、FR-017・FR-018）。
import { describe, expect, it } from "vitest";
import {
  analyzeSchema,
  applyDefaults,
  canRender,
  checkOptions,
  type OptionField,
  validateOptions,
} from "./schema";

const obj = (properties: Record<string, unknown>, extra = {}) => ({
  type: "object",
  properties,
  ...extra,
});

function fieldsOf(schema: Record<string, unknown>): OptionField[] {
  const result = analyzeSchema(schema);
  if (!result.ok) throw new Error(`unsupported: ${result.unsupported}`);
  return result.fields;
}

describe("範囲の判定", () => {
  it("R4 の項目をすべて描ける。順序は properties の宣言の順", () => {
    const result = analyzeSchema(
      obj(
        {
          b: { type: "boolean", title: "B", description: "d", default: true },
          i: { type: "integer", minimum: 1, maximum: 9 },
          n: { type: "number", minimum: 0.5 },
          s: {
            type: "string",
            minLength: 1,
            maxLength: 5,
            pattern: "^[a-z]+$",
          },
          e: { type: "string", enum: ["x", "y"] },
          ne: { type: "integer", enum: [1, 2] },
          a: { type: "array", items: { type: "string", enum: ["p", "q"] } },
        },
        { required: ["s"] },
      ),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.fields.map((f) => f.key)).toEqual([
      "b",
      "i",
      "n",
      "s",
      "e",
      "ne",
      "a",
    ]);
    expect(result.fields.map((f) => f.kind)).toEqual([
      "boolean",
      "integer",
      "number",
      "string",
      "enum",
      "enum",
      "multi",
    ]);
    expect(result.fields[0]).toMatchObject({
      title: "B",
      description: "d",
      default: true,
      required: false,
    });
    expect(result.fields[3]?.required).toBe(true);
  });

  it("properties が空・無いルートも描ける（項目なし）", () => {
    expect(fieldsOf({ type: "object" })).toEqual([]);
    expect(fieldsOf(obj({}))).toEqual([]);
  });

  it.each([
    ["$ref", { $ref: "#/$defs/x" }],
    ["oneOf", { oneOf: [{ type: "string" }] }],
    ["anyOf", { anyOf: [{ type: "string" }] }],
    ["allOf", { allOf: [{ type: "string" }] }],
    ["入れ子の object", { type: "object", properties: {} }],
    ["patternProperties", { type: "string", patternProperties: {} }],
    ["条件", JSON.parse('{"type":"string","if":{},"then":{}}')],
    ["型の配列", { type: ["string", "null"] }],
    ["type が無い", { title: "x" }],
    [
      "array の items が文字の enum でない",
      { type: "array", items: { type: "integer" } },
    ],
    ["array の items が無い", { type: "array" }],
    ["enum が空", { type: "string", enum: [] }],
    ["enum の値の型が違う", { type: "string", enum: [1] }],
    ["未対応の語", { type: "number", multipleOf: 2 }],
    ["不正な pattern", { type: "string", pattern: "(" }],
    ["長すぎる pattern", { type: "string", pattern: "a".repeat(300) }],
    ["既定値が型に合わない", { type: "integer", default: "x" }],
  ])("範囲外（%s）は、項目名つきで「描けない」", (_name, field) => {
    const result = analyzeSchema(obj({ ok: { type: "boolean" }, bad: field }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.unsupported).toEqual(["bad"]);
  });

  it("ルートの範囲外は、ルートを指す", () => {
    for (const root of [
      { type: "string" },
      { type: "object", oneOf: [] },
      { type: "object", $ref: "#" },
      { type: "object", properties: {}, patternProperties: {} },
      {},
    ]) {
      const result = analyzeSchema(root);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.unsupported).toEqual(["(root)"]);
    }
  });

  it("描けない項目は、すべて挙げる。required にあるのに properties に無い項目も", () => {
    const result = analyzeSchema(
      obj(
        { a: { $ref: "#" }, b: { oneOf: [] }, c: { type: "string" } },
        { required: ["ghost"] },
      ),
    );
    expect(result).toEqual({ ok: false, unsupported: ["a", "b", "ghost"] });
  });

  it("危険なキー名・多すぎる項目は描けない", () => {
    const props = JSON.parse('{"__proto__": {"type": "string"}}');
    expect(analyzeSchema(obj(props)).ok).toBe(false);
    const many = Object.fromEntries(
      Array.from({ length: 101 }, (_, i) => [`k${i}`, { type: "string" }]),
    );
    expect(analyzeSchema(obj(many)).ok).toBe(false);
  });

  it("canRender は、描けないとき項目名を理由に入れる", () => {
    expect(canRender(obj({ a: { type: "string" } }))).toEqual({ ok: true });
    const result = canRender(obj({ x: { $ref: "#" } }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain("x");
  });
});

describe("既定値の補完", () => {
  const fields = fieldsOf(
    obj({
      a: { type: "boolean", default: true },
      b: { type: "string" },
      c: { type: "integer", default: 3 },
    }),
  );

  it("無い項目だけ default で補う。default の無い項目は入れない", () => {
    expect(applyDefaults(fields, { c: 9 })).toEqual({ a: true, c: 9 });
  });

  it("スキーマに無いキーは捨てる", () => {
    expect(applyDefaults(fields, { zzz: 1 })).toEqual({ a: true, c: 3 });
  });

  it("__proto__ を持ち込めない", () => {
    const hostile = JSON.parse('{"__proto__": {"x": 1}}');
    const out = applyDefaults(fields, hostile);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe("検査", () => {
  const fields = fieldsOf(
    obj(
      {
        i: { type: "integer", minimum: 1, maximum: 5 },
        n: { type: "number", minimum: 0 },
        s: { type: "string", minLength: 2, maxLength: 4, pattern: "^[a-z]+$" },
        e: { type: "string", enum: ["x", "y"] },
        a: { type: "array", items: { type: "string", enum: ["p", "q"] } },
        b: { type: "boolean" },
      },
      { required: ["s"] },
    ),
  );
  const errors = (values: Record<string, unknown>) => {
    const r = validateOptions(fields, values);
    return r.ok ? null : r.errors;
  };

  it("正しい値は、そのまま返す（必須だけ）", () => {
    expect(validateOptions(fields, { s: "ab" })).toEqual({
      ok: true,
      value: { s: "ab" },
    });
  });

  it("必須の欠け・空の文字は required", () => {
    expect(errors({})).toEqual({ s: { code: "required" } });
    expect(errors({ s: "" })).toEqual({ s: { code: "required" } });
  });

  it("数の範囲・整数・型", () => {
    expect(errors({ s: "ab", i: 0 })).toEqual({
      i: { code: "min", limit: 1 },
    });
    expect(errors({ s: "ab", i: 6 })).toEqual({
      i: { code: "max", limit: 5 },
    });
    expect(errors({ s: "ab", i: 1.5 })).toEqual({ i: { code: "type" } });
    expect(errors({ s: "ab", i: "3" })).toEqual({ i: { code: "type" } });
    expect(errors({ s: "ab", n: Number.NaN })).toEqual({ n: { code: "type" } });
    expect(errors({ s: "ab", n: -0.1 })).toEqual({
      n: { code: "min", limit: 0 },
    });
    expect(errors({ s: "ab", n: 0.25 })).toBeNull();
  });

  it("文字の長さ（コードポイント）・pattern", () => {
    expect(errors({ s: "a" })).toEqual({ s: { code: "minLength", limit: 2 } });
    expect(errors({ s: "abcde" })).toEqual({
      s: { code: "maxLength", limit: 4 },
    });
    expect(errors({ s: "AB" })).toEqual({ s: { code: "pattern" } });
    expect(errors({ s: 12 })).toEqual({ s: { code: "type" } });
  });

  it("選択・複数選択・真偽", () => {
    expect(errors({ s: "ab", e: "z" })).toEqual({ e: { code: "enum" } });
    expect(errors({ s: "ab", a: ["p", "z"] })).toEqual({ a: { code: "enum" } });
    expect(errors({ s: "ab", a: ["p", "p"] })).toEqual({ a: { code: "enum" } });
    expect(errors({ s: "ab", a: "p" })).toEqual({ a: { code: "type" } });
    expect(errors({ s: "ab", b: "true" })).toEqual({ b: { code: "type" } });
    expect(errors({ s: "ab", a: ["p"], e: "y", b: false })).toBeNull();
  });

  it("任意の文字が空なら、未指定として扱う", () => {
    const opt = fieldsOf(obj({ s: { type: "string", minLength: 2 } }));
    expect(validateOptions(opt, { s: "" })).toEqual({ ok: true, value: {} });
  });

  it("スキーマに無いキーは、検査を通った値に入れない", () => {
    expect(validateOptions(fields, { s: "ab", extra: 1 })).toEqual({
      ok: true,
      value: { s: "ab" },
    });
  });

  it("極端に長い文字は拒否する", () => {
    const f = fieldsOf(obj({ s: { type: "string" } }));
    const r = validateOptions(f, { s: "a".repeat(100_001) });
    expect(r.ok).toBe(false);
  });
});

describe("checkOptions（実行の直前にも使う）", () => {
  it("描けないスキーマは unsupported（項目名つき）。値は通さない", () => {
    expect(checkOptions(obj({ x: { $ref: "#" } }), {})).toEqual({
      ok: false,
      reason: "unsupported",
      items: ["x"],
    });
  });

  it("誤りは invalid（項目ごとのエラー）。通ったら既定値を補った値", () => {
    const schema = obj({
      n: { type: "integer", default: 2, maximum: 3 },
      s: { type: "string", default: "a" },
    });
    expect(checkOptions(schema, {})).toEqual({
      ok: true,
      value: { n: 2, s: "a" },
    });
    const bad = checkOptions(schema, { n: 9 });
    expect(bad).toMatchObject({ ok: false, reason: "invalid" });
  });

  it("スキーマが無い（null）ときは空の設定", () => {
    expect(checkOptions(null, { a: 1 })).toEqual({ ok: true, value: {} });
  });
});

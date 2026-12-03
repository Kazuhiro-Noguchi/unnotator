// `optionsSchema`（JSON Schema）の、コアが描ける範囲の判定・検査・既定値の補完（research.md R4）。
// 検査器の依存は足さない（自前）。範囲外は「描けない」とし、どの項目かを返す（FR-017）。
// フォームでの即時の検査にも、実行の直前の検査にも、同じ関数（`checkOptions`）を使う。

import type { Usable } from "../porters";

export const MAX_FIELDS = 100;
const MAX_PATTERN = 256;
/** 文字の値の最大の長さ（コードポイント。極端に長い入力で正規表現が遅くならないように）。 */
const MAX_STRING = 100_000;
const MAX_ENUM = 1000;
const ROOT = "(root)";

export type OptionField = {
  key: string;
  kind: "boolean" | "integer" | "number" | "string" | "enum" | "multi";
  title?: string;
  description?: string;
  required: boolean;
  default?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  /** `enum` と `multi` の選択肢。 */
  choices?: (string | number)[];
};

export type FieldError = {
  code:
    | "required"
    | "type"
    | "min"
    | "max"
    | "minLength"
    | "maxLength"
    | "pattern"
    | "enum";
  limit?: number;
};

export type Analysis =
  | { ok: true; fields: OptionField[] }
  | { ok: false; unsupported: string[] };

const ANNOTATIONS = ["title", "description", "default", "examples", "$comment"];
const ROOT_ALLOWED = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "$schema",
  "$id",
  ...ANNOTATIONS,
]);
const FIELD_ALLOWED = new Set([
  "type",
  "enum",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "items",
  ...ANNOTATIONS,
]);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const hasOnly = (obj: Record<string, unknown>, allowed: Set<string>) =>
  Object.keys(obj).every((k) => allowed.has(k));
const length = (text: string) => Array.from(text).length;
const optString = (v: unknown): string | undefined =>
  typeof v === "string" ? v : undefined;
const finite = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

function compilePattern(pattern: string): RegExp | null {
  if (pattern.length > MAX_PATTERN) return null;
  try {
    return new RegExp(pattern, "u");
  } catch {
    return null;
  }
}

function typeMatches(type: string, value: unknown): boolean {
  if (type === "string") return typeof value === "string";
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return finite(value);
  return typeof value === "boolean";
}

/** 1 項目を読む。範囲外なら `null`。 */
function readField(
  key: string,
  required: boolean,
  raw: unknown,
): OptionField | null {
  if (!isRecord(raw) || !hasOnly(raw, FIELD_ALLOWED)) return null;
  const type = raw.type;
  const field: OptionField = { key, kind: "string", required };
  const title = optString(raw.title);
  const description = optString(raw.description);
  if (title !== undefined) field.title = title;
  if (description !== undefined) field.description = description;

  if (type === "array") {
    const items = raw.items;
    if (
      !isRecord(items) ||
      !(items.type === undefined || items.type === "string") ||
      !Array.isArray(items.enum) ||
      items.enum.length === 0 ||
      items.enum.length > MAX_ENUM ||
      !items.enum.every((v) => typeof v === "string") ||
      !hasOnly(items, new Set(["type", "enum", ...ANNOTATIONS]))
    ) {
      return null;
    }
    field.kind = "multi";
    field.choices = items.enum as string[];
    if (raw.default !== undefined) {
      const d = raw.default;
      if (
        !Array.isArray(d) ||
        !d.every((v) => (field.choices as unknown[]).includes(v)) ||
        new Set(d).size !== d.length
      ) {
        return null;
      }
      field.default = d;
    }
    return field;
  }

  if (
    type !== "boolean" &&
    type !== "integer" &&
    type !== "number" &&
    type !== "string"
  ) {
    return null;
  }

  if (raw.enum !== undefined) {
    if (
      type === "boolean" ||
      !Array.isArray(raw.enum) ||
      raw.enum.length === 0 ||
      raw.enum.length > MAX_ENUM ||
      !raw.enum.every((v) => typeMatches(type, v))
    ) {
      return null;
    }
    field.kind = "enum";
    field.choices = raw.enum as (string | number)[];
  } else {
    field.kind = type;
  }

  for (const name of ["minimum", "maximum"] as const) {
    if (raw[name] === undefined) continue;
    if (!(type === "integer" || type === "number") || !finite(raw[name])) {
      return null;
    }
    field[name] = raw[name];
  }
  for (const name of ["minLength", "maxLength"] as const) {
    if (raw[name] === undefined) continue;
    const n = raw[name];
    if (
      type !== "string" ||
      typeof n !== "number" ||
      !Number.isInteger(n) ||
      n < 0
    ) {
      return null;
    }
    field[name] = n;
  }
  if (raw.pattern !== undefined) {
    if (
      type !== "string" ||
      typeof raw.pattern !== "string" ||
      compilePattern(raw.pattern) === null
    ) {
      return null;
    }
    field.pattern = raw.pattern;
  }

  if (raw.default !== undefined) {
    if (!typeMatches(type, raw.default)) return null;
    if (
      field.kind === "enum" &&
      !field.choices?.includes(raw.default as never)
    ) {
      return null;
    }
    field.default = raw.default;
  }
  return field;
}

/** スキーマが、コアの描ける範囲か。範囲外なら、描けない項目の名前（ルートは `(root)`）を返す。 */
export function analyzeSchema(schema: Record<string, unknown>): Analysis {
  if (
    !isRecord(schema) ||
    schema.type !== "object" ||
    !hasOnly(schema, ROOT_ALLOWED) ||
    (schema.properties !== undefined && !isRecord(schema.properties)) ||
    (schema.required !== undefined &&
      !(
        Array.isArray(schema.required) &&
        schema.required.every((r) => typeof r === "string")
      )) ||
    (schema.additionalProperties !== undefined &&
      typeof schema.additionalProperties !== "boolean")
  ) {
    return { ok: false, unsupported: [ROOT] };
  }
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  const names = Object.keys(properties);
  const requiredList = (schema.required ?? []) as string[];
  const required = new Set(requiredList);

  if (names.length > MAX_FIELDS) return { ok: false, unsupported: [ROOT] };

  const fields: OptionField[] = [];
  const unsupported: string[] = [];
  for (const key of names) {
    const field =
      key === "__proto__"
        ? null
        : readField(key, required.has(key), properties[key]);
    if (field === null) unsupported.push(key);
    else fields.push(field);
  }
  for (const key of requiredList) {
    if (!(key in properties) && !unsupported.includes(key))
      unsupported.push(key);
  }
  return unsupported.length > 0
    ? { ok: false, unsupported }
    : { ok: true, fields };
}

/** `PorterList` の `canRender` として使える形。理由に、描けない項目名を入れる。 */
export function canRender(schema: Record<string, unknown>): Usable {
  const result = analyzeSchema(schema);
  return result.ok
    ? { ok: true }
    : {
        ok: false,
        reason: `optionsSchema is not supported: ${result.unsupported.join(", ")}`,
      };
}

/** 無い項目を、`default` で補う。スキーマに無いキーは捨てる。 */
export function applyDefaults(
  fields: readonly OptionField[],
  values: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (Object.hasOwn(values, field.key) && values[field.key] !== undefined) {
      out[field.key] = values[field.key];
    } else if (field.default !== undefined) {
      out[field.key] = structuredClone(field.default);
    }
  }
  return out;
}

/** 1 項目の値を検査する。`undefined`（未指定）は、必須かどうかだけを見る。 */
export function validateField(
  field: OptionField,
  value: unknown,
): FieldError | null {
  const missing =
    value === undefined ||
    (typeof value === "string" && value === "" && field.kind !== "enum") ||
    (field.kind === "multi" && Array.isArray(value) && value.length === 0);
  if (missing) return field.required ? { code: "required" } : null;

  switch (field.kind) {
    case "boolean":
      return typeof value === "boolean" ? null : { code: "type" };
    case "integer":
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        return { code: "type" };
      }
      if (field.kind === "integer" && !Number.isInteger(value)) {
        return { code: "type" };
      }
      if (field.minimum !== undefined && value < field.minimum) {
        return { code: "min", limit: field.minimum };
      }
      if (field.maximum !== undefined && value > field.maximum) {
        return { code: "max", limit: field.maximum };
      }
      return null;
    }
    case "string": {
      if (typeof value !== "string") return { code: "type" };
      const n = length(value);
      if (n > MAX_STRING) return { code: "maxLength", limit: MAX_STRING };
      if (field.minLength !== undefined && n < field.minLength) {
        return { code: "minLength", limit: field.minLength };
      }
      if (field.maxLength !== undefined && n > field.maxLength) {
        return { code: "maxLength", limit: field.maxLength };
      }
      if (field.pattern !== undefined) {
        const re = compilePattern(field.pattern);
        if (re === null || !re.test(value)) return { code: "pattern" };
      }
      return null;
    }
    case "enum":
      return (field.choices as unknown[]).includes(value)
        ? null
        : typeof value === "string" || typeof value === "number"
          ? { code: "enum" }
          : { code: "type" };
    case "multi": {
      if (!Array.isArray(value)) return { code: "type" };
      const ok =
        value.every((v) => (field.choices as unknown[]).includes(v)) &&
        new Set(value).size === value.length;
      return ok ? null : { code: "enum" };
    }
  }
}

export type Validation =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; errors: Record<string, FieldError> };

/** 値を検査する。通ったときは、スキーマの項目だけの値（未指定の空の文字は外す）。 */
export function validateOptions(
  fields: readonly OptionField[],
  values: Record<string, unknown>,
): Validation {
  const errors: Record<string, FieldError> = {};
  const value: Record<string, unknown> = {};
  for (const field of fields) {
    const v = Object.hasOwn(values, field.key) ? values[field.key] : undefined;
    const error = validateField(field, v);
    if (error !== null) {
      errors[field.key] = error;
      continue;
    }
    const unset =
      v === undefined ||
      (typeof v === "string" && v === "" && field.kind !== "enum") ||
      (Array.isArray(v) && v.length === 0);
    if (!unset) value[field.key] = v;
  }
  return Object.keys(errors).length > 0
    ? { ok: false, errors }
    : { ok: true, value };
}

export type OptionsCheck =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: "unsupported"; items: string[] }
  | { ok: false; reason: "invalid"; errors: Record<string, FieldError> };

/**
 * 設定の検査（既定値を補ってから）。画面の即時の検査にも、実行の直前にも使う。
 * 拡張機能へ渡すのは、`ok: true` の `value` だけ。スキーマが無い（`null`）ときは空の設定。
 */
export function checkOptions(
  schema: Record<string, unknown> | null,
  values: Record<string, unknown>,
): OptionsCheck {
  if (schema === null) return { ok: true, value: {} };
  const analysis = analyzeSchema(schema);
  if (!analysis.ok) {
    return { ok: false, reason: "unsupported", items: analysis.unsupported };
  }
  const result = validateOptions(
    analysis.fields,
    applyDefaults(analysis.fields, values),
  );
  return result.ok
    ? result
    : { ok: false, reason: "invalid", errors: result.errors };
}

// porter（書き出し・取り込みの形式）の一覧（specs/012-import-export/data-model.md の PorterEntry。FR-006・FR-007）。
// 有効な拡張機能（`ExtensionEntryDto`）の `porters` から作る。拡張機能の有効 / 無効・導入・削除の通知を受けたら、
// 呼び出し側が `refresh()` を呼ぶ（011 のストアと同じ流儀）。

import type { ExtensionEntryDto_Deserialize } from "../../ipc/bindings";
import { sanitizeText } from "../sanitize-text";

const NAME_MAX = 80;
const TITLE_MAX = 80;
const EXT_MAX = 32;
const TYPE_MAX = 80;

export type PorterKind = "export" | "import";
export type PorterTarget = "annotations" | "assets";

export type Usable = { ok: true } | { ok: false; reason: string };

export type PorterEntry = {
  /** `<拡張機能 ID>/<porter の id>`（`ui.porterOptions` のキーにも使う）。 */
  key: string;
  kind: PorterKind;
  extId: string;
  extName: string;
  /** 解決済みの表示名（`sanitizeText` 済み。HTML として解釈しない）。 */
  title: string;
  fileExtensions: string[];
  output: "file" | "folder";
  /** `annotations`（既定）または `assets`（アセットの追加）。 */
  target: PorterTarget;
  /** `target` が `assets` のときの媒体種別。省略 = すべて。 */
  mediaTypes?: string[];
  /** 省略 = すべての種別に対応。 */
  annotationTypes?: string[];
  includesRelations: boolean;
  includesGroups: boolean;
  /** `null` なら設定なし。 */
  optionsSchema: Record<string, unknown> | null;
  usable: Usable;
};

/** 一覧の元（`ExtensionEntryDto` の、使う項目だけ）。 */
export type PorterSource = Pick<
  ExtensionEntryDto_Deserialize,
  "id" | "status" | "porters"
> & { display_name?: string | null };

/** 設定フォームがコアの描ける範囲か（US3 の `options-form/schema.ts` が与える）。 */
export type CanRender = (schema: Record<string, unknown>) => Usable;

export type PorterListDeps = {
  /** 拡張機能の一覧（`ExtensionsPort.list`）。 */
  list(): Promise<readonly PorterSource[]>;
  /** 権限に同意済みか（`ExtensionsPort.permissions` の `declared` から `pending` を除いたもの）。 */
  granted(extId: string, permission: string): Promise<boolean>;
  canRender?: CanRender | undefined;
};

export type PorterList = {
  entries(): readonly PorterEntry[];
  /** 読み直す。変わったときだけ購読者へ知らせる。失敗は投げる（前の一覧のまま）。 */
  refresh(): Promise<void>;
  subscribe(listener: () => void): () => void;
};

function parseSchema(
  text: string | null | undefined,
): { schema: Record<string, unknown> | null } | { error: string } {
  if (text === null || text === undefined || text === "") {
    return { schema: null };
  }
  try {
    const value: unknown = JSON.parse(text);
    if (value !== null && typeof value === "object" && !Array.isArray(value)) {
      return { schema: value as Record<string, unknown> };
    }
  } catch {
    // 下で扱う
  }
  return { error: "optionsSchema is not a valid JSON object" };
}

async function build(
  source: PorterSource,
  deps: PorterListDeps,
): Promise<PorterEntry[]> {
  const extName = sanitizeText(source.display_name ?? source.id, NAME_MAX);
  const entries: PorterEntry[] = [];
  for (const p of source.porters) {
    const kind: PorterKind = p.kind === "import" ? "import" : "export";
    const permission = kind === "export" ? "fs.export" : "fs.import";
    const parsed = parseSchema(p.options_schema);
    let optionsSchema: Record<string, unknown> | null = null;
    let usable: Usable = { ok: true };
    const target: PorterTarget =
      p.target === "assets" ? "assets" : "annotations";
    // アセットを追加する取り込みは、ファイルを読む権限に加えて、アセットを書く権限が要る。
    const missing = !(await deps.granted(source.id, permission))
      ? permission
      : kind === "import" &&
          target === "assets" &&
          !(await deps.granted(source.id, "assets.write"))
        ? "assets.write"
        : null;
    if (missing !== null) {
      usable = { ok: false, reason: `${missing} is not granted` };
    } else if ("error" in parsed) {
      usable = { ok: false, reason: parsed.error };
    } else {
      optionsSchema = parsed.schema;
      if (optionsSchema !== null && deps.canRender) {
        usable = deps.canRender(optionsSchema);
      }
    }
    const entry: PorterEntry = {
      key: `${source.id}/${p.id}`,
      kind,
      extId: source.id,
      extName,
      title: sanitizeText(p.title, TITLE_MAX),
      fileExtensions: p.file_extensions.map((e) => sanitizeText(e, EXT_MAX)),
      output: p.output === "folder" ? "folder" : "file",
      target,
      includesRelations: p.includes_relations,
      includesGroups: p.includes_groups,
      optionsSchema,
      usable,
    };
    if (p.media_types) {
      entry.mediaTypes = p.media_types.map((t) => sanitizeText(t, TYPE_MAX));
    }
    if (p.annotation_types) {
      entry.annotationTypes = p.annotation_types.map((t) =>
        sanitizeText(t, TYPE_MAX),
      );
    }
    entries.push(entry);
  }
  return entries;
}

export function createPorterList(deps: PorterListDeps): PorterList {
  let current: readonly PorterEntry[] = [];
  let signature = "[]";
  const listeners = new Set<() => void>();

  async function refresh(): Promise<void> {
    const sources = await deps.list();
    const next: PorterEntry[] = [];
    for (const source of sources) {
      if (source.status !== "enabled") continue;
      next.push(...(await build(source, deps)));
    }
    const nextSignature = JSON.stringify(next);
    if (nextSignature === signature) return;
    signature = nextSignature;
    current = next;
    for (const listener of [...listeners]) listener();
  }

  return {
    entries: () => current,
    refresh,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

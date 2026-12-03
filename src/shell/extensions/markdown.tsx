// 拡張機能の説明（Markdown）を、安全な要素に描く。HTML は解釈せず（`innerHTML` を使わず）、すべて文字として出す。
// 使える書き方: 見出し（# ～ ###）・段落・箇条書き（- / 1.）・引用（>）・コードブロック（```）・太字・斜体・インラインコード・リンク（http / https のみ）・水平線。
import { For, type JSX } from "solid-js";

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; children: Inline[] }
  | { kind: "em"; children: Inline[] }
  | { kind: "link"; href: string; children: Inline[] };

/** 箇条書きの 1 項目。`sub` は、インデントした下の階層（入れ子の箇条書き・続きの段落）。 */
export interface ListItem {
  children: Inline[];
  sub: Block[];
}

export type Block =
  | { kind: "heading"; level: 1 | 2 | 3; children: Inline[] }
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "list"; ordered: boolean; items: ListItem[] }
  | { kind: "quote"; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "rule" };

const INLINE =
  /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|_([^_\s][^_]*)_|\[([^\]]+)\]\(([^)\s]+)\)/;

/** http / https だけを、リンクにする。 */
export function safeHref(href: string): string | null {
  try {
    const url = new URL(href);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function parseInline(source: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let rest = source;
  while (rest.length > 0) {
    const m = INLINE.exec(rest);
    if (!m || depth > 4) {
      out.push({ kind: "text", text: rest });
      break;
    }
    if (m.index > 0) out.push({ kind: "text", text: rest.slice(0, m.index) });
    if (m[1] !== undefined) out.push({ kind: "code", text: m[1] });
    else if (m[2] !== undefined || m[3] !== undefined)
      out.push({
        kind: "strong",
        children: parseInline((m[2] ?? m[3]) as string, depth + 1),
      });
    else if (m[4] !== undefined || m[5] !== undefined)
      out.push({
        kind: "em",
        children: parseInline((m[4] ?? m[5]) as string, depth + 1),
      });
    else {
      const href = safeHref(m[7] as string);
      const children = parseInline(m[6] as string, depth + 1);
      if (href) out.push({ kind: "link", href, children });
      else out.push(...children);
    }
    rest = rest.slice(m.index + m[0].length);
  }
  return out;
}

/** 行の先頭の、共通の空白を取り除く。 */
function dedent(lines: string[]): string[] {
  const indents = lines
    .filter((l) => l.trim() !== "")
    .map((l) => (/^\s*/.exec(l) as RegExpExecArray)[0].length);
  const n = indents.length === 0 ? 0 : Math.min(...indents);
  return lines.map((l) =>
    l.slice(Math.min(n, (/^\s*/.exec(l) as RegExpExecArray)[0].length)),
  );
}

export function parseMarkdown(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;
  const startsBlock = (line: string) =>
    /^(#{1,3}\s|[-*+]\s|\d+\.\s|>|```|(-{3,}|\*{3,})\s*$)/.test(line);
  while (i < lines.length) {
    const line = lines[i] as string;
    if (line.trim() === "") {
      i++;
      continue;
    }
    if (line.startsWith("```")) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] as string).startsWith("```")) {
        body.push(lines[i] as string);
        i++;
      }
      i++;
      blocks.push({ kind: "code", text: body.join("\n") });
      continue;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: (heading[1] as string).length as 1 | 2 | 3,
        children: parseInline(heading[2] as string),
      });
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push({ kind: "rule" });
      i++;
      continue;
    }
    const list = /^([-*+]|\d+\.)\s+/.exec(line);
    if (list) {
      const ordered = /\d/.test(list[1] as string);
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = /^([-*+]|\d+\.)\s+(.*)$/.exec(lines[i] as string);
        if (!m || /\d/.test(m[1] as string) !== ordered) break;
        i++;
        // 次の項目までの、インデントした行（空行をはさんでもよい）は、この項目の下の階層
        const sub: string[] = [];
        while (i < lines.length) {
          const next = lines[i] as string;
          if (/^\s+\S/.test(next)) {
            sub.push(next);
            i++;
            continue;
          }
          if (next.trim() !== "") break;
          let j = i;
          while (j < lines.length && (lines[j] as string).trim() === "") j++;
          if (j < lines.length && /^\s+\S/.test(lines[j] as string)) {
            sub.push("");
            i = j;
            continue;
          }
          break;
        }
        items.push({
          children: parseInline(m[2] as string),
          sub: sub.length === 0 ? [] : parseMarkdown(dedent(sub).join("\n")),
        });
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }
    if (line.startsWith(">")) {
      const body: string[] = [];
      while (i < lines.length && (lines[i] as string).startsWith(">")) {
        body.push((lines[i] as string).replace(/^>\s?/, ""));
        i++;
      }
      blocks.push({ kind: "quote", children: parseInline(body.join(" ")) });
      continue;
    }
    const body: string[] = [];
    while (
      i < lines.length &&
      (lines[i] as string).trim() !== "" &&
      !startsBlock(lines[i] as string)
    ) {
      body.push((lines[i] as string).trim());
      i++;
    }
    if (body.length === 0) {
      body.push(line.trim());
      i++;
    }
    blocks.push({ kind: "paragraph", children: parseInline(body.join(" ")) });
  }
  return blocks;
}

function InlineView(props: { items: Inline[] }): JSX.Element {
  return (
    <For each={props.items}>
      {(item) => {
        switch (item.kind) {
          case "text":
            return <>{item.text}</>;
          case "code":
            return <code>{item.text}</code>;
          case "strong":
            return (
              <strong>
                <InlineView items={item.children} />
              </strong>
            );
          case "em":
            return (
              <em>
                <InlineView items={item.children} />
              </em>
            );
          case "link":
            return (
              <a href={item.href} target="_blank" rel="noopener noreferrer">
                <InlineView items={item.children} />
              </a>
            );
        }
      }}
    </For>
  );
}

function BlocksView(props: { blocks: Block[] }): JSX.Element {
  return (
    <For each={props.blocks}>
      {(block) => {
        switch (block.kind) {
          case "heading": {
            const body = <InlineView items={block.children} />;
            return block.level === 1 ? (
              <h4>{body}</h4>
            ) : block.level === 2 ? (
              <h5>{body}</h5>
            ) : (
              <h6>{body}</h6>
            );
          }
          case "paragraph":
            return (
              <p>
                <InlineView items={block.children} />
              </p>
            );
          case "list": {
            const items = (
              <For each={block.items}>
                {(item) => (
                  <li>
                    <InlineView items={item.children} />
                    <BlocksView blocks={item.sub} />
                  </li>
                )}
              </For>
            );
            return block.ordered ? <ol>{items}</ol> : <ul>{items}</ul>;
          }
          case "quote":
            return (
              <blockquote>
                <InlineView items={block.children} />
              </blockquote>
            );
          case "code":
            return (
              <pre>
                <code>{block.text}</code>
              </pre>
            );
          case "rule":
            return <hr />;
        }
      }}
    </For>
  );
}

export function Markdown(props: { source: string }): JSX.Element {
  return (
    <div class="markdown">
      <BlocksView blocks={parseMarkdown(props.source)} />
    </div>
  );
}

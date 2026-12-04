// @vitest-environment happy-dom
// 形式ごとの設定のフォームの試験（T048。contracts/ui-behavior.md の 4、FR-016・FR-017・FR-018）。
import { createSignal } from "solid-js";
import { render } from "solid-js/web";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLanguage } from "../../../i18n";
import OptionsForm from "./OptionsForm";

let dispose: (() => void) | undefined;
beforeEach(() => setLanguage("ja"));
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

const schema = (properties: Record<string, unknown>, required?: string[]) => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
});

/** 値を持つ親つきで描く。`onChange` の最新の値を `latest()` で読む。 */
function setup(
  s: Record<string, unknown>,
  initial: Record<string, unknown> = {},
  onValid?: (ok: boolean) => void,
) {
  const changes: Record<string, unknown>[] = [];
  let latest = initial;
  const [value, setValue] = createSignal(initial);
  dispose = render(
    () => (
      <OptionsForm
        schema={s}
        value={value()}
        onChange={(next) => {
          changes.push(next);
          latest = next;
          setValue(next);
        }}
        onValidity={onValid}
      />
    ),
    document.body,
  );
  return { changes, latest: () => latest };
}

const q = <T extends Element = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
const all = <T extends Element = HTMLElement>(selector: string) => [
  ...document.querySelectorAll<T>(selector),
];
const field = (key: string) => q(`.options-field[data-key="${key}"]`);
const input = (event: string, el: Element, value: string) => {
  (el as HTMLInputElement).value = value;
  el.dispatchEvent(new Event(event, { bubbles: true }));
};

describe("部品の対応", () => {
  it("boolean はスイッチ", () => {
    const { latest } = setup(
      schema({ flag: { type: "boolean", title: "旗" } }),
    );
    const sw = field("flag")?.querySelector<HTMLInputElement>(
      "input[type=checkbox][role=switch]",
    );
    expect(sw).not.toBeNull();
    sw?.click();
    expect(latest()).toEqual({ flag: true });
  });

  it("string はテキスト入力。空にすると、値から外れる", () => {
    const { latest } = setup(schema({ name: { type: "string" } }), {
      name: "a",
    });
    const el =
      field("name")?.querySelector<HTMLInputElement>("input[type=text]");
    expect(el?.value).toBe("a");
    input("input", el as Element, "abc");
    expect(latest()).toEqual({ name: "abc" });
    input("input", el as Element, "");
    expect(latest()).toEqual({});
  });

  it("enum は 5 件以下ならラジオ、6 件以上なら選択", () => {
    const small = setup(
      schema({ m: { type: "string", enum: ["a", "b", "c"] } }),
    );
    const radios = all<HTMLInputElement>(
      '.options-field[data-key="m"] input[type=radio]',
    );
    expect(radios).toHaveLength(3);
    radios[1]?.click();
    expect(small.latest()).toEqual({ m: "b" });
    dispose?.();
    document.body.innerHTML = "";

    const many = setup(
      schema({ m: { type: "string", enum: ["a", "b", "c", "d", "e", "f"] } }),
    );
    const select = field("m")?.querySelector<HTMLSelectElement>("select");
    expect(select?.options.length).toBeGreaterThanOrEqual(6);
    // テーマの色（ダークでも読める）を使う入力欄と同じ見た目。
    expect(select?.classList.contains("palette-input")).toBe(true);
    input("change", select as Element, "e");
    expect(many.latest()).toEqual({ m: "e" });
  });

  it("数の enum は、数のまま値にする", () => {
    const { latest } = setup(
      schema({ q: { type: "integer", enum: [1, 2, 3] } }),
    );
    all<HTMLInputElement>(
      '.options-field[data-key="q"] input[type=radio]',
    )[2]?.click();
    expect(latest()).toEqual({ q: 3 });
  });

  it("integer / number は数の入力。数にならない文字は、型のエラーにする", () => {
    const { latest } = setup(schema({ n: { type: "integer", minimum: 1 } }));
    const el =
      field("n")?.querySelector<HTMLInputElement>("input[type=number]");
    expect(el).not.toBeNull();
    input("input", el as Element, "7");
    expect(latest()).toEqual({ n: 7 });
    input("input", el as Element, "");
    expect(latest()).toEqual({});
  });

  it("文字の enum の array はチェックボックスの群", () => {
    const { latest } = setup(
      schema({
        t: { type: "array", items: { type: "string", enum: ["p", "q"] } },
      }),
    );
    const boxes = all<HTMLInputElement>(
      '.options-field[data-key="t"] input.options-multi-choice',
    );
    expect(boxes).toHaveLength(2);
    boxes[1]?.click();
    boxes[0]?.click();
    expect(latest()).toEqual({ t: ["p", "q"] });
    boxes[1]?.click();
    expect(latest()).toEqual({ t: ["p"] });
  });

  it("項目は properties の宣言の順", () => {
    setup(schema({ z: { type: "boolean" }, a: { type: "boolean" } }));
    expect(
      all(".options-field").map((e) => e.getAttribute("data-key")),
    ).toEqual(["z", "a"]);
  });
});

describe("ラベル・補足・必須", () => {
  it("title をラベルに、description を補足に出す。title が無ければキー名", () => {
    setup(
      schema({
        a: { type: "boolean", title: "旗", description: "説明です" },
        b: { type: "boolean" },
      }),
    );
    expect(field("a")?.querySelector(".options-label")?.textContent).toContain(
      "旗",
    );
    expect(field("a")?.querySelector(".options-description")?.textContent).toBe(
      "説明です",
    );
    expect(field("b")?.querySelector(".options-label")?.textContent).toContain(
      "b",
    );
  });

  it("required の項目に印をつける", () => {
    setup(schema({ a: { type: "string" }, b: { type: "string" } }, ["a"]));
    expect(field("a")?.querySelector(".options-required")).not.toBeNull();
    expect(field("b")?.querySelector(".options-required")).toBeNull();
  });

  it("拡張機能の文字は HTML として解釈しない", () => {
    setup(
      schema({
        a: {
          type: "string",
          title: "<img src=x onerror=alert(1)>",
          description: "<b>強い</b>",
        },
      }),
    );
    expect(q("img")).toBeNull();
    expect(q("b")).toBeNull();
    expect(field("a")?.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(field("a")?.textContent).toContain("<b>強い</b>");
  });

  it("長すぎる文字は、制限して出す", () => {
    setup(
      schema({
        a: {
          type: "boolean",
          title: "T".repeat(500),
          description: "D".repeat(5000),
        },
      }),
    );
    expect(
      field("a")?.querySelector(".options-label")?.textContent?.length,
    ).toBeLessThan(200);
    expect(
      field("a")?.querySelector(".options-description")?.textContent?.length,
    ).toBeLessThanOrEqual(1000);
  });
});

describe("検査のエラー", () => {
  it("項目の下に出し、直すと消える。連動して onValidity を呼ぶ", () => {
    const onValid = vi.fn();
    setup(
      schema({ n: { type: "integer", minimum: 1, maximum: 5 } }),
      { n: 9 },
      onValid,
    );
    const error = () => field("n")?.querySelector(".options-error");
    expect(error()?.textContent).toContain("5");
    expect(onValid).toHaveBeenLastCalledWith(false);
    input("input", field("n")?.querySelector("input") as Element, "3");
    expect(error()).toBeNull();
    expect(onValid).toHaveBeenLastCalledWith(true);
  });

  it("必須が空なら、エラーと無効", () => {
    const onValid = vi.fn();
    setup(schema({ s: { type: "string" } }, ["s"]), {}, onValid);
    expect(field("s")?.querySelector(".options-error")).not.toBeNull();
    expect(onValid).toHaveBeenLastCalledWith(false);
  });

  it("pattern・長さのエラー", () => {
    setup(
      schema({ s: { type: "string", pattern: "^[a-z]+$", maxLength: 3 } }),
      {
        s: "ABCD",
      },
    );
    expect(field("s")?.querySelector(".options-error")).not.toBeNull();
  });

  it("エラーは、その項目だけに出る。入力欄は aria-invalid", () => {
    setup(
      schema({ a: { type: "integer", minimum: 1 }, b: { type: "integer" } }),
      {
        a: 0,
      },
    );
    expect(field("a")?.querySelector(".options-error")).not.toBeNull();
    expect(field("b")?.querySelector(".options-error")).toBeNull();
    expect(
      field("a")?.querySelector("input")?.getAttribute("aria-invalid"),
    ).toBe("true");
  });
});

describe("描けないとき", () => {
  it("フォームの代わりに、項目名つきの案内を出す。無効を知らせる", () => {
    const onValid = vi.fn();
    setup(schema({ x: { $ref: "#/y" }, ok: { type: "boolean" } }), {}, onValid);
    const note = q(".options-unsupported");
    expect(note?.textContent).toContain("表示できません");
    expect(note?.textContent).toContain("x");
    expect(q(".options-field")).toBeNull();
    expect(onValid).toHaveBeenLastCalledWith(false);
  });

  it("項目名も、HTML として解釈しない", () => {
    setup(schema({ "<b>x</b>": { oneOf: [] } }));
    expect(q(".options-unsupported b")).toBeNull();
    expect(q(".options-unsupported")?.textContent).toContain("<b>x</b>");
  });
});

describe("無効にする", () => {
  it("disabled のときは、入力できない", () => {
    dispose = render(
      () => (
        <OptionsForm
          schema={schema({ a: { type: "string" } })}
          value={{}}
          onChange={() => {}}
          disabled
        />
      ),
      document.body,
    );
    expect(q<HTMLFieldSetElement>(".options-form")?.disabled).toBe(true);
  });
});

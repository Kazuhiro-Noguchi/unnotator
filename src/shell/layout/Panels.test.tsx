// @vitest-environment happy-dom
// タブつきのパネル（ボトムパネル）: タブの選択・右端の操作（`headerActions`）・見切れたときの「⌄」の一覧。
import { render } from "solid-js/web";
import { afterEach, describe, expect, it } from "vitest";
import { t } from "../../i18n";
import { layout, views } from "../services";
import { BottomPanel } from "./Panels";

const disposers: Array<() => void> = [];
let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  for (const d of disposers.splice(0)) d();
  document.body.innerHTML = "";
  layout.selectBottomTab("output");
  Reflect.deleteProperty(HTMLElement.prototype, "scrollWidth");
  Reflect.deleteProperty(HTMLElement.prototype, "clientWidth");
});

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function register(
  id: string,
  title: string,
  actions?: () => HTMLElement,
): void {
  const registration = views.register({
    id,
    title: { ja: title, en: title },
    location: "panel",
    source: "test",
    render: () => document.createElement("div"),
    ...(actions === undefined ? {} : { headerActions: actions }),
  });
  disposers.push(() => registration.dispose());
}

/** happy-dom には寸法が無いので、タブの列の「中身の幅」と「見える幅」を差し替える。 */
function stubWidths(scrollWidth: number, clientWidth: number): void {
  Object.defineProperty(HTMLElement.prototype, "scrollWidth", {
    configurable: true,
    get: () => scrollWidth,
  });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => clientWidth,
  });
}

async function mount(): Promise<HTMLElement> {
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => <BottomPanel height={200} />, root);
  await flush();
  return root;
}

const tabs = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLButtonElement>('[role="tab"]')].map(
    (b) => b.textContent,
  );
const moreButton = (root: HTMLElement) =>
  root.querySelector<HTMLButtonElement>(".tab-overflow > button");

describe("BottomPanel のタブ", () => {
  it("パネルに登録されたビューが、タブとして並び、押すと選ばれる", async () => {
    register("t-one", "Alpha");
    register("t-two", "Beta");
    const root = await mount();
    expect(tabs(root)).toEqual(["Alpha", "Beta"]);
    root.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]?.click();
    await flush();
    expect(layout.get().bottom.tab).toBe("t-two");
    expect(
      root
        .querySelector('[role="tab"][data-tab="t-two"]')
        ?.getAttribute("aria-selected"),
    ).toBe("true");
  });
});

describe("タブの列の右端の操作（headerActions）", () => {
  it("選んでいるビューの操作が、右端に出る。タブを替えると入れ替わる", async () => {
    const action = (label: string) => () => {
      const b = document.createElement("button");
      b.textContent = label;
      return b;
    };
    register("t-one", "Alpha", action("do-alpha"));
    register("t-two", "Beta");
    register("t-three", "Gamma", action("do-gamma"));
    layout.selectBottomTab("t-one");
    const root = await mount();
    expect(root.querySelector(".tab-actions")?.textContent).toBe("do-alpha");
    layout.selectBottomTab("t-two");
    await flush();
    // 操作を持たないビューのときは、右端に何も出さない
    expect(root.querySelector(".tab-actions")).toBeNull();
    layout.selectBottomTab("t-three");
    await flush();
    expect(root.querySelector(".tab-actions")?.textContent).toBe("do-gamma");
  });
});

describe("タブが見切れたときの「⌄」", () => {
  it("収まっているときは、出さない", async () => {
    register("t-one", "Alpha");
    stubWidths(100, 300);
    const root = await mount();
    expect(moreButton(root)).toBeNull();
  });

  it("見切れたときだけ出て、押すとタブの一覧が開き、選ぶと切り替わって閉じる", async () => {
    register("t-one", "Alpha");
    register("t-two", "Beta");
    register("t-three", "Gamma");
    stubWidths(400, 100);
    const root = await mount();
    const more = moreButton(root);
    expect(more).not.toBeNull();
    expect(more?.getAttribute("aria-label")).toBe(t("panel.tabs.more"));
    expect(root.querySelector('[role="menu"]')).toBeNull();

    more?.click();
    await flush();
    const items = [
      ...root.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'),
    ];
    expect(items.map((i) => i.textContent)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(more?.getAttribute("aria-expanded")).toBe("true");

    items[2]?.click();
    await flush();
    expect(layout.get().bottom.tab).toBe("t-three");
    expect(root.querySelector('[role="menu"]')).toBeNull();
  });

  it("一覧の外を押すと、閉じる", async () => {
    register("t-one", "Alpha");
    stubWidths(400, 100);
    const root = await mount();
    moreButton(root)?.click();
    await flush();
    expect(root.querySelector('[role="menu"]')).not.toBeNull();
    document.body.click();
    await flush();
    expect(root.querySelector('[role="menu"]')).toBeNull();
  });
});

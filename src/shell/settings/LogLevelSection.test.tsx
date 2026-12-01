// @vitest-environment happy-dom
import { render } from "solid-js/web";
import { afterEach, expect, it } from "vitest";
import { t } from "../../i18n";
import { createLogLevelStore } from "../log-level";
import { createLogLevelSection } from "./LogLevelSection";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

it("ログレベルを選べる（既定は info）。選択肢は翻訳しない原文", () => {
  const saved: string[] = [];
  const store = createLogLevelStore({ save: (l) => void saved.push(l) });
  const section = createLogLevelSection({ store });
  const root = document.createElement("div");
  document.body.append(root);
  dispose = render(() => section.render(), root);
  const select = root.querySelector("select") as HTMLSelectElement;
  expect(select.value).toBe("info");
  expect([...select.options].map((o) => o.textContent)).toEqual([
    "debug",
    "info",
    "warn",
    "error",
  ]);
  expect(root.textContent).toContain(t("settings.advanced.log.help"));
  select.value = "debug";
  select.dispatchEvent(new Event("change", { bubbles: true }));
  expect(store.level()).toBe("debug");
  expect(saved).toEqual(["debug"]);
});

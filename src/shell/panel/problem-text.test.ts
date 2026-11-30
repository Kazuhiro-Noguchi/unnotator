import { describe, expect, it } from "vitest";
import { t } from "../../i18n";
import {
  describePythonProblem,
  type ProblemAction,
  PYTHON_REASON_CODES,
} from "./problem-text";

const ACTIONS: ProblemAction[] = ["retry", "stop", "openOutput", "chooseTrust"];

describe("Python の問題の文言の表", () => {
  it("理由のコードは 11 種", () => {
    expect([...PYTHON_REASON_CODES].sort()).toEqual(
      [
        "bad_frame",
        "crashed",
        "env_sync_cancelled",
        "env_sync_failed",
        "protocol_mismatch",
        "python_not_found",
        "python_too_old",
        "start_blocked",
        "start_timeout",
        "too_many_crashes",
        "uv_not_found",
      ].sort(),
    );
  });

  it.each(PYTHON_REASON_CODES)(
    "%s は、日英の見出し・説明と、取れる対処を持つ",
    (code) => {
      const text = describePythonProblem(code);
      expect(text.known).toBe(true);
      expect(text.code).toBe(code);
      for (const language of ["ja", "en"] as const) {
        const title = t(text.titleKey, language);
        const body = t(text.bodyKey, language);
        expect(title.length).toBeGreaterThan(0);
        expect(body.length).toBeGreaterThan(0);
      }
      expect(text.actions.length).toBeGreaterThan(0);
      for (const action of text.actions) expect(ACTIONS).toContain(action);
    },
  );

  it("コードだけの項目が無い（見出し・説明がコードそのものではなく、コードを含まない）", () => {
    for (const code of PYTHON_REASON_CODES) {
      const text = describePythonProblem(code);
      for (const language of ["ja", "en"] as const) {
        for (const value of [
          t(text.titleKey, language),
          t(text.bodyKey, language),
        ]) {
          expect(value).not.toBe(code);
          if (code.includes("_")) expect(value).not.toContain(code);
          expect(value).not.toMatch(/^[a-z_]+$/);
        }
      }
    }
  });

  it("SC-008 の 4 種（異常終了・環境の失敗・uv 不在・起動の遮断）に項目がある", () => {
    for (const code of [
      "crashed",
      "env_sync_failed",
      "uv_not_found",
      "start_blocked",
    ]) {
      expect(describePythonProblem(code).known).toBe(true);
    }
  });

  it("start_blocked の対処は [信頼を選ぶ]", () => {
    expect(describePythonProblem("start_blocked").actions).toContain(
      "chooseTrust",
    );
  });

  it("再試行できない・できる対処は、状態に合っている（crashed は再試行・停止・出力）", () => {
    expect(describePythonProblem("crashed").actions).toEqual([
      "retry",
      "stop",
      "openOutput",
    ]);
  });

  it("uv_not_found の本文に導入方法があり、外部のリンクは無い", () => {
    const text = describePythonProblem("uv_not_found");
    const ja = t(text.bodyKey, "ja");
    const en = t(text.bodyKey, "en");
    expect(ja).toMatch(/インストール|導入/);
    expect(en).toMatch(/install/i);
    for (const body of [ja, en]) {
      expect(body).toContain("uv");
      expect(body).not.toMatch(/https?:|:\/\/|www\./i);
    }
  });

  it("表に無いコードは、汎用の文言で、コードを添える", () => {
    const text = describePythonProblem("brand_new_code");
    expect(text.known).toBe(false);
    expect(text.code).toBe("brand_new_code");
    expect(t(text.titleKey, "ja").length).toBeGreaterThan(0);
    expect(t(text.bodyKey, "en").length).toBeGreaterThan(0);
    expect(t(text.bodyKey, "ja")).not.toContain("brand_new_code");
    expect(text.actions).toContain("openOutput");
  });

  it("Object のプロパティ名（constructor など）を、表のコードと取り違えない", () => {
    expect(describePythonProblem("constructor").known).toBe(false);
    expect(describePythonProblem("__proto__").known).toBe(false);
  });
});

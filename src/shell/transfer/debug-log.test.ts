// debug ログの試験: 付けるもの（拡張機能・porter・セッション・理由コード）と、出さないもの（中身・パス）。
import { describe, expect, it } from "vitest";
import type { TransferLogFields } from "./debug-log";
import { createFakeTransferPort } from "./port-fake";
import { createTransferRunner } from "./runner";

const EXT = "com.example.a";

describe("transfer debug log", () => {
  it("tags every line and never carries content or paths", async () => {
    const lines: { event: string; fields: TransferLogFields }[] = [];
    const fake = createFakeTransferPort({
      importStageBegin: async () => ({ stage: "stage-1" }),
      importOpen: async () => ({ session: "imp-1", entries: ["secret.csv"] }),
    });
    const runner = createTransferRunner({
      port: fake.port,
      host: {
        runExport: async () => ({ written: 0, skipped: [] }),
        // 拡張機能の失敗の文に、アノテーションのデータが入っていても、ログには出ない
        runImport: async () => {
          throw new Error('label="SECRET-ANNOTATION-DATA"');
        },
      },
      log: (event, fields) => lines.push({ event, fields }),
    });
    const report = await runner.startImport({
      porter: { key: `${EXT}/csv`, extId: EXT, title: "CSV", input: "file" },
      location: "/Users/me/SECRET-PATH/in.csv",
      options: { note: "SECRET-OPTION" },
    });
    expect(report.failure?.code).toBe("extension_failed");

    expect(lines.length).toBeGreaterThan(0);
    for (const { fields } of lines) {
      expect(fields.extension).toBe(EXT);
      expect(fields.porter).toBe(`${EXT}/csv`);
      expect(typeof fields.session).toBe("string");
    }
    const finished = lines.find((l) => l.event === "finished");
    expect(finished?.fields.reason).toBe("extension_failed");
    const text = JSON.stringify(lines);
    for (const secret of [
      "SECRET-ANNOTATION-DATA",
      "SECRET-PATH",
      "SECRET-OPTION",
      "secret.csv",
    ])
      expect(text).not.toContain(secret);
  });
});

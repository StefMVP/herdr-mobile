import { test, expect } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("audio that fails to transcribe is kept on the server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-dict-"));
  process.env.HM_DICTATION_DIR = dir;
  const { dictate } = await import("../server/app.ts");
  const audio = new TextEncoder().encode("not audio");
  await expect(dictate(audio)).rejects.toThrow();
  const kept = readdirSync(dir);
  expect(kept.length).toBe(1);
  expect(readFileSync(join(dir, kept[0]), "utf8")).toBe("not audio");
});

import { test, expect } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dictate, dictationRequest } from "../server/app.ts";

test("audio that fails to transcribe is kept on the server", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hm-dict-"));
  try {
    const request = new Request("http://localhost/api/dictate", { method: "POST", body: "not audio" });
    const response = await dictationRequest(request, (audio) => dictate(audio, dir));
    expect(response.status).toBe(422);
    const kept = readdirSync(dir);
    expect(kept.length).toBe(1);
    expect(readFileSync(join(dir, kept[0]), "utf8")).toBe("not audio");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("dictation accepts recordings above the old upload limit", async () => {
  const body = new Uint8Array(25_000_001);
  const request = new Request("http://localhost/api/dictate", { method: "POST", body });
  const response = await dictationRequest(request, async (audio) => {
    expect(audio.length).toBe(body.length);
    return "Recording transcribed";
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ text: "Recording transcribed" });
});

test("empty and oversized uploads return distinct errors", async () => {
  const empty = new Request("http://localhost/api/dictate", { method: "POST" });
  const huge = new Request("http://localhost/api/dictate", { method: "POST", headers: { "content-length": "67108865" } });
  const recognize = async () => { throw new Error("Invalid upload reached Hex"); };
  expect((await dictationRequest(empty, recognize)).status).toBe(400);
  expect((await dictationRequest(huge, recognize)).status).toBe(413);
});

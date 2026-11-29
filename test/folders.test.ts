import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { folders } from "../server/app.ts";
import { matchFolders } from "../web/src/model.ts";

test("the folder picker uses local desktop recents and finds non-Git projects", async () => {
  const root = await mkdtemp(join(homedir(), ".hm-folders-"));
  try {
    const projects = join(root, "Work");
    const localExile = join(projects, "localexile");
    const recent = join(projects, "another/nested");
    const shared = join(root, "shared.json");
    await Promise.all([mkdir(localExile, { recursive: true }), mkdir(recent, { recursive: true })]);
    await writeFile(shared, JSON.stringify({ "space-create.folders": {
      "": [recent, localExile, recent, join(projects, "deleted")],
      remote: [join(projects, "another")],
    } }));
    const result = await folders({ env: { HM_PROJECT_DIRS: projects }, shared });
    expect(result.recent.map((f) => f.path)).toEqual([recent, localExile]);
    for (const query of ["local", "exile", "Local Exile", "local-exile"]) {
      expect(matchFolders(result, query).map((f) => f.path)).toEqual([localExile]);
    }
    expect(matchFolders(result, "nested").map((f) => f.path)).toEqual([recent]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

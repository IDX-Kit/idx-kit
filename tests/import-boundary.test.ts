import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

test("the demo site cannot import the engine from an Astro page", (t) => {
  const directory = mkdtempSync("examples/demo-site/import-boundary-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const page = join(directory, "boundary.astro");
  writeFileSync(
    page,
    '---\nimport "@idx-kit/engine/src/http/app.ts";\n---\n<p>Example</p>\n',
  );
  const result = spawnSync(
    "node_modules/.bin/oxlint",
    ["--format", "json", page],
    { encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /no-restricted-imports/);
});

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";

export const configs = {
  engine: "packages/engine/wrangler.jsonc",
  site: "examples/demo-site/wrangler.jsonc",
  sync: "packages/engine/wrangler.sync.jsonc",
};
export const defaultEngineName = "idx-kit-engine";

export async function readConfig(path) {
  const text = await readFile(path, "utf8");
  const parsed = ts.parseConfigFileTextToJson(path, text);
  assert.ok(!parsed.error, "Worker config must parse");
  assert.ok(
    !/idx_secret_|postgres(?:ql)?:\/\/|password\s*[=:]/i.test(text),
    "No credentials in config",
  );
  return { config: parsed.config };
}
export function checkConfig(
  config,
  kind,
  source = true,
  hyperdriveId = "00000000000000000000000000000000",
  engineName = defaultEngineName,
) {
  const installer = kind === "api";
  const engine = kind === "engine" || installer;
  const hostedSync = kind === "sync" && !source;
  const allowed = [
    "name",
    "compatibility_date",
    "compatibility_flags",
    "workers_dev",
    "preview_urls",
    "observability",
    ...(kind === "site" ? ["routes", "services"] : ["main"]),
    ...(engine || kind === "sync" ? ["hyperdrive"] : []),
    ...(engine ? ["placement"] : []),
    ...(installer ? ["routes"] : []),
    ...(engine || kind === "sync" ? ["triggers"] : []),
    ...(hostedSync ? ["vars"] : []),
  ];
  if (source || kind !== "site")
    assert.ok(
      Object.keys(config).every((key) => allowed.includes(key)),
      "Only approved config fields",
    );
  assert.equal(config.workers_dev, false);
  assert.equal(config.preview_urls, false);
  assert.ok(!("account_id" in config));
  assert.ok(!("route" in config));
  if (hostedSync) {
    assert.ok(
      typeof config.vars?.IDX_SYNC_FEED_JSON === "string" &&
        Object.keys(config.vars).length === 1,
      "Only approved sync vars",
    );
  } else {
    assert.ok(!config.vars || Object.keys(config.vars).length === 0);
  }
  assert.ok(!config.env || Object.keys(config.env).length === 0);
  assert.equal(config.observability?.enabled, true);
  assert.notEqual(config.observability?.logs?.enabled, false);
  if (engine) assert.deepEqual(config.triggers, { crons: ["*/5 * * * *"] });

  if (kind !== "site") {
    if (installer) {
      assert.equal(config.name, engineName);
      assert.deepEqual(config.routes, []);
    } else assert.ok(!("routes" in config), "No public routes");
    if (kind === "sync")
      assert.ok(
        config.compatibility_flags?.includes("global_fetch_strictly_public"),
      );
    assert.deepEqual(config.hyperdrive, [
      {
        binding: engine ? "HYPERDRIVE" : "LISTING_WRITER_HYPERDRIVE",
        id: hyperdriveId,
      },
    ]);
  } else {
    // Access is configured for this domain and the demo's own engine.
    assert.deepEqual(config.routes, [
      { pattern: "demo.idxkit.com", custom_domain: true },
    ]);
    assert.deepEqual(config.services, [
      { binding: "IDX_ENGINE", service: "idx-kit-demo-engine" },
    ]);
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  for (const [kind, path] of Object.entries(configs)) {
    const { config } = await readConfig(path);
    checkConfig(config, kind);
    if (kind === "sync") {
      const entry = resolve(dirname(path), config.main);
      const contents = await readFile(entry, "utf8");
      const ast = ts.createSourceFile(entry, contents, ts.ScriptTarget.Latest);
      const handler = ast.statements.find(ts.isExportAssignment)?.expression;
      assert.ok(handler && ts.isObjectLiteralExpression(handler));
      assert.deepEqual(
        handler.properties.map((property) => property.name?.getText(ast)),
        ["scheduled"],
      );
    }
  }
  if (process.argv[2]) {
    const { config } = await readConfig(process.argv[2]);
    checkConfig(config, "site", false);
  }
  console.log("Worker exposure, credentials and binding checks PASS.");
}

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import {
  checkConfig,
  configs,
  readConfig,
} from "../scripts/check-worker-config.mjs";

async function deployCommand(t, command, stub) {
  const directory = await mkdtemp(join(tmpdir(), "worker-deploy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(
    join(directory, "npx"),
    `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const [tool, action, flag, file, ...options] = process.argv.slice(2);
assert.deepEqual([tool, action, flag], ["wrangler", "deploy", "--config"]);
assert.ok(options.includes("--dry-run"));
${stub}
`,
    { mode: 0o700 },
  );
  return {
    directory,
    run(env, options = [], intercept = true) {
      return spawnSync(
        "npm",
        ["run", "--silent", command, "--", "--dry-run", ...options],
        {
          env: {
            ...env,
            PATH: intercept ? `${directory}:${env.PATH}` : env.PATH,
          },
          encoding: "utf8",
        },
      );
    },
  };
}

test("engine settings reject public addresses, credentials and another database", async () => {
  const { config } = await readConfig(configs.engine);
  for (const patch of [
    { workers_dev: true },
    { preview_urls: true },
    { routes: ["synthetic.example.invalid/*"] },
    { env: { other: { workers_dev: true } } },
    { vars: { IDX_SECRET_KEY: "synthetic-marker" } },
    { hyperdrive: [{ binding: "HYPERDRIVE", id: "1".repeat(32) }] },
  ])
    assert.throws(() => checkConfig({ ...config, ...patch }, "engine"));
});

test("engine deploy dry-runs a private API against the supplied Hyperdrive", async (t) => {
  const original = await readFile(configs.engine, "utf8");
  const id = "1234567890abcdef1234567890abcdef";
  const env = {
    ...process.env,
    CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: "false",
    WRANGLER_SEND_METRICS: "false",
    ENGINE_HYPERDRIVE_ID: id,
    ENGINE_WORKER_NAME: "",
    DEMO_HYPERDRIVE_ID: "1".repeat(32),
  };
  for (const name of [
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_API_KEY",
    "CLOUDFLARE_ACCOUNT_ID",
    "DATABASE_URL",
    "MIGRATION_DATABASE_URL",
    "RUNTIME_DATABASE_URL",
    "RUNTIME_DATABASE_PASSWORD",
    "IDX_SECRET_KEY",
  ])
    delete env[name];
  const deploy = await deployCommand(
    t,
    "engine:deploy",
    `const { spawnSync } = require("node:child_process");
const path = require("node:path");
fs.copyFileSync(file, path.join(__dirname, "generated.json"));
if (!options.includes("--outdir")) process.exit(0);
const result = spawnSync(tool, [action, flag, file, ...options], { stdio: "inherit" });
assert.ifError(result.error);
process.exitCode = result.status ?? 1;`,
  );
  const { directory } = deploy;
  function run(settings = {}, build = false) {
    const options = build ? ["--outdir", join(directory, "bundle")] : [];
    return deploy.run({ ...env, ...settings }, options);
  }
  const missing = run({ ENGINE_HYPERDRIVE_ID: "" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Missing ENGINE_HYPERDRIVE_ID/);
  const captured = join(directory, "generated.json");
  await assert.rejects(readFile(captured), { code: "ENOENT" });

  for (const override of ["", "example-listings-api"]) {
    const build = override === "";
    const result = run({ ENGINE_WORKER_NAME: override }, build);
    const log = result.stdout + result.stderr;
    assert.equal(result.status, 0, log);
    if (build) assert.match(log, new RegExp(`HYPERDRIVE.*${id}`));
    assert.doesNotMatch(
      log,
      /idx-kit-demo-engine|demo:(prepare|seed|db:migrate)|key registration/,
    );
    const { config } = await readConfig(captured);
    const name = override || "idx-kit-engine";
    checkConfig(config, "api", false, id, name);
  }
  assert.equal(await readFile(configs.engine, "utf8"), original);
});

test("sync deploy checks JSON and YAML settings and removes its temporary config", async (t) => {
  const guide = await readFile(
    new URL("../docs/feed-sync.md", import.meta.url),
    "utf8",
  );
  const feed = parse(guide.match(/```yaml\n([\s\S]+?)```/)[1]);
  const input = structuredClone(feed);
  input.disclosures.approvedFeedBlocks[0].unused = "synthetic-unknown-field";
  const id = "1234567890abcdef1234567890abcdef";
  const secrets = [
    "IDX_SYNC_FEED_TOKEN",
    "LISTING_WRITER_DATABASE_PASSWORD",
    "LISTING_WRITER_DATABASE_URL",
    "MIGRATION_DATABASE_URL",
    "RESEND_API_KEY",
    "TURNSTILE_SECRET_KEY",
  ];
  const marker = "synthetic_sync_deploy_credential";
  const env = {
    ...process.env,
    SYNC_HYPERDRIVE_ID: id,
    IDX_SYNC_FEED_JSON: JSON.stringify(input),
  };
  delete env.IDX_SYNC_FEED_FILE;
  for (const name of secrets) env[name] = marker;
  const deploy = await deployCommand(
    t,
    "sync:deploy",
    `for (const name of ${JSON.stringify([...secrets, "IDX_SYNC_FEED_JSON", "IDX_SYNC_FEED_FILE"])}) assert.equal(process.env[name], undefined);
console.log(JSON.stringify({ file, config: JSON.parse(fs.readFileSync(file, "utf8")) }));`,
  );
  const bundleRoot = process.env.IDX_TEST_WORKER_BUNDLES;
  function run(settings, intercept = true, options = []) {
    const outdir =
      !intercept && bundleRoot ? join(bundleRoot, "sync") : deploy.directory;
    const result = deploy.run(
      { ...env, ...settings },
      ["--outdir", outdir, ...options],
      intercept,
    );
    assert.ok(!(result.stdout + result.stderr).includes(marker));
    return result;
  }
  function generated(settings = {}) {
    const result = run(settings);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }

  const feedPath = join(deploy.directory, "feed.yaml");
  const fileSettings = { IDX_SYNC_FEED_FILE: feedPath };
  for (const contents of [
    undefined,
    `feedId: !${marker} [`,
    stringify({ ...input, details: { hide: [marker] } }),
    `${stringify(feed)}details:\n  hide: [YearBuilt]\n  hide: [LivingArea]\n`,
  ]) {
    if (contents !== undefined)
      await writeFile(feedPath, contents, { mode: 0o600 });
    const result = run(fileSettings);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(
      result.stderr,
      "Sync deploy: IDX_SYNC_FEED_FILE must point to valid YAML feed settings.\n",
    );
  }
  await writeFile(feedPath, stringify(input), { mode: 0o600 });

  const { file, config } = generated();
  await assert.rejects(readFile(file), { code: "ENOENT" });
  assert.deepEqual(config.hyperdrive, [
    { binding: "LISTING_WRITER_HYPERDRIVE", id },
  ]);
  const generatedFeed = JSON.parse(config.vars.IDX_SYNC_FEED_JSON);
  assert.equal(
    generatedFeed.disclosures.approvedFeedBlocks[0].unused,
    undefined,
  );
  assert.deepEqual(generatedFeed, {
    changeField: "ModificationTimestamp",
    ...feed,
  });
  const fromFile = generated({ ...fileSettings, IDX_SYNC_FEED_JSON: "{" });
  assert.deepEqual(fromFile.config, config);
  assert.deepEqual(config.triggers, { crons: ["*/30 * * * *"] });
  for (const settings of [{}, fileSettings]) {
    const paused = generated({ ...settings, IDX_SYNC_SCHEDULE: "off" });
    assert.deepEqual(paused.config.triggers, { crons: [] });
  }
  const badFilter = run({
    IDX_SYNC_FEED_JSON: JSON.stringify({
      ...feed,
      propertyUrl: `${feed.propertyUrl}?filter=a`,
    }),
  });
  assert.equal(badFilter.status, 1);
  assert.match(badFilter.stderr, /use a single \$filter query parameter/);
  for (const [name, value] of [
    ["SYNC_HYPERDRIVE_ID", ""],
    ["SYNC_HYPERDRIVE_ID", "0".repeat(32)],
    ["IDX_SYNC_FEED_JSON", ""],
    ["IDX_SYNC_FEED_JSON", "{"],
    ["IDX_SYNC_SCHEDULE", "* * * * *\n* * * * *"],
  ]) {
    const result = run({ [name]: value });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.ok(result.stderr.includes(name));
  }
  const secretsPath = join(deploy.directory, "secrets.json");
  await writeFile(
    secretsPath,
    JSON.stringify({ IDX_SYNC_FEED_TOKEN: marker }),
    { mode: 0o600 },
  );
  const dryRun = run({ ...fileSettings, IDX_SYNC_FEED_JSON: "" }, false, [
    "--secrets-file",
    secretsPath,
  ]);
  assert.equal(dryRun.status, 0, dryRun.stdout + dryRun.stderr);
});

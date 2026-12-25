import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { validateResponse } from "./contract.ts";
import { execute, keyCommand, startEngine } from "./runtime.ts";

test("the packed client installs, type-checks and calls the engine", async (t) => {
  const tarball = process.env.IDX_CLIENT_TARBALL;
  assert.ok(tarball, "Set IDX_CLIENT_TARBALL to the npm pack output");
  const { stdout: files } = await execute("tar", ["-tzf", tarball]);
  assert.deepEqual(files.trim().split("\n").sort(), [
    "package/LICENSE.md",
    "package/dist/generated.d.ts",
    "package/dist/generated.js",
    "package/package.json",
  ]);

  const directory = await mkdtemp(join(tmpdir(), "idx-client-install-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const options = { cwd: directory };
  await writeFile(join(directory, "package.json"), '{"private":true}\n');
  const install = (tarball: string) =>
    execute(
      "npm",
      ["install", "--ignore-scripts", "--no-audit", "--no-fund", tarball],
      options,
    );
  await install(tarball);
  const installedLicense = join(
    directory,
    "node_modules/@idx-kit/client/LICENSE.md",
  );
  assert.equal(
    await readFile(installedLicense, "utf8"),
    await readFile("LICENSE.md", "utf8"),
  );
  await writeFile(
    join(directory, "discover.mts"),
    `import { configure, discoverServer, type DiscoveryResponse } from "@idx-kit/client";

configure({ serverUrl: "http://127.0.0.1:8787", timeout: 5000 });
const { data, response } = await discoverServer({}, { envelope: true });
const body: DiscoveryResponse = data;
console.log(JSON.stringify({ body, status: response.status, headers: [...response.headers] }));
`,
  );
  await execute(
    process.execPath,
    [
      resolve("node_modules/typescript/bin/tsc"),
      "--strict",
      "--module",
      "NodeNext",
      "--target",
      "ES2023",
      "discover.mts",
    ],
    options,
  );

  const engine = await startEngine();
  t.after(() => engine.stop());
  const { stdout } = await execute(process.execPath, ["discover.mjs"], options);
  const { body, status, headers } = JSON.parse(stdout);
  assert.equal(status, 200);
  validateResponse("/api", new Response(null, { status, headers }), body);
  assert.ok(
    body.data.supportedVersions.some(
      (version: { major: string }) => version.major === "v1",
    ),
  );

  const key = await keyCommand(
    directory,
    "create",
    "site_demo_primary",
    "listings:read",
  );
  t.after(async () => {
    await keyCommand(directory, "revoke", key.id);
  });
  await install(
    "https://github.com/IDX-Kit/idx-kit/releases/download/client-v0.2.0/idx-kit-client-0.2.0.tgz",
  );
  const previous = JSON.parse(
    await readFile(
      join(directory, "node_modules/@idx-kit/client/package.json"),
      "utf8",
    ),
  );
  assert.equal(previous.version, "0.2.0");
  await writeFile(
    join(directory, "listing.mjs"),
    `
    import { readFile } from "node:fs/promises";
    import { configure, getListing } from "@idx-kit/client";
    const secret = (await readFile(process.argv[2], "utf8")).trim();
    configure({ serverUrl: "http://127.0.0.1:8787", auth: { bearer: secret } });
    const { data } = await getListing({ path: { listingId: "lst_demo_0001" } }, { envelope: true });
    console.log(JSON.stringify(data.data));
  `,
  );
  const result = await execute(
    process.execPath,
    ["listing.mjs", key.path],
    options,
  );
  const listing = JSON.parse(result.stdout);
  assert.equal(listing.price.amount, "425000.00");
  assert.equal(listing.details.BathroomsTotalInteger, 1);
});

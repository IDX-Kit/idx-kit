import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

test("each fixture file has original synthetic provenance and a matching checksum", async () => {
  const directory = new URL("../fixtures/", import.meta.url);
  const rights = await readFile(new URL("RIGHTS.md", directory), "utf8");
  assert.match(rights, /original synthetic data created for IDX Kit/);
  assert.match(rights, /IDX Kit maintainers/);
  assert.match(rights, /Source: invented/);
  for (const name of [
    "feeds.json",
    "sites.json",
    "listings.json",
    "withheld-listings.json",
  ]) {
    const bytes = await readFile(new URL(name, directory));
    assert.ok(
      rights.includes(
        `| ${name} | \`${createHash("sha256").update(bytes).digest("hex")}\``,
      ),
    );
  }
  for (const number of ["001", "002", "003"]) {
    const name = `synthetic-house-${number}.svg`;
    const bytes = await readFile(
      new URL(`../examples/demo-site/assets/${name}`, import.meta.url),
    );
    assert.ok(rights.includes(`| [${name}]`));
    assert.ok(
      rights.includes(createHash("sha256").update(bytes).digest("hex")),
    );
    assert.match(bytes.toString(), />SYNTHETIC<\/text>/);
  }
});

test("each RESO field path appears once in the property detail policy", async () => {
  const file = new URL(
    "../packages/engine/src/domain/reso-fields.json",
    import.meta.url,
  );
  const fields = JSON.parse(await readFile(file, "utf8")) as {
    shown: string[];
    shownUnlessAddressWithheld: string[];
    records: Record<string, string[]>;
  };
  const names = [
    ...fields.shown,
    ...fields.shownUnlessAddressWithheld,
    ...Object.entries(fields.records).flatMap(([record, fields]) => [
      record,
      ...fields.map((field) => `${record}.${field}`),
    ]),
  ];
  assert.equal(new Set(names).size, names.length);
});

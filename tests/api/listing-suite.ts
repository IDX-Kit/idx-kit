import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import type { TestContext } from "node:test";
import pg from "pg";
import { FixtureConnector } from "@idx-kit/engine/src/connectors/fixture.ts";
import { seed } from "@idx-kit/engine/src/db/seed.ts";
import {
  keyCommand,
  preserveKeys,
  setListingRequestLimit,
  startEngine,
} from "./runtime.ts";

export async function listingSuite(t: TestContext, limitedScopes: string) {
  const directory = await mkdtemp(`${tmpdir()}/idx-listings-`);
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const restoreOriginalKeys = await preserveKeys(db);
  t.after(async () => {
    try {
      await restoreOriginalKeys();
    } finally {
      try {
        await db.end();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
  const fixtures = await new FixtureConnector().read();
  const key = await keyCommand(
    directory,
    "create",
    "site_demo_primary",
    "listings:read",
  );
  const other = await keyCommand(
    directory,
    "create",
    "site_demo_other",
    "listings:read",
    "other",
  );
  const limited = await keyCommand(
    directory,
    "create",
    "site_demo_primary",
    limitedScopes,
    "limited",
  );
  await setListingRequestLimit(db, key.id, 1000);
  const engine = await startEngine();
  t.after(() => engine.stop());
  const reset = () => seed(db, fixtures);
  return { directory, db, fixtures, key, other, limited, engine, reset };
}

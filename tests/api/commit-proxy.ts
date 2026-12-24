import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";

// PostgreSQL ErrorResponse, including its length and terminated fields.
const fields = Buffer.from("SERROR\0CXX000\0MSynthetic commit reply error\0\0");
const header = Buffer.alloc(5);
header[0] = 0x45;
header.writeInt32BE(4 + fields.length, 1);
const errorReply = Buffer.concat([header, fields]);

export async function commitProxy(mode: "drop" | "error" | "silent") {
  const target = new URL(process.env.DATABASE_URL!);
  const server = createServer((client) => {
    const upstream = createConnection({
      host: target.hostname,
      port: Number(target.port || 5432),
    });
    client.pipe(upstream);
    client.on("error", () => upstream.destroy());
    client.on("close", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    upstream.on("close", () => client.destroy());

    let pending: Buffer = Buffer.alloc(0);
    let withholding = false;
    upstream.on("data", (chunk: Buffer) => {
      if (withholding) return;
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 5) {
        const size = 1 + pending.readInt32BE(1);
        if (pending.length < size) break;
        const message = pending.subarray(0, size);
        pending = pending.subarray(size);
        // Wait for CommandComplete so PostgreSQL has already committed.
        if (message[0] === 0x43 && message.toString("utf8", 5) === "COMMIT\0") {
          if (mode === "drop") {
            client.destroy();
            return;
          }
          if (mode === "silent") {
            withholding = true;
            return;
          }
          client.write(errorReply);
        } else client.write(message);
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const proxy = new URL(target);
  proxy.hostname = "127.0.0.1";
  proxy.port = String(address.port);
  proxy.searchParams.set("sslmode", "disable");
  return {
    url: proxy.href,
    async close() {
      const closed = once(server, "close");
      server.close();
      await closed;
    },
  };
}

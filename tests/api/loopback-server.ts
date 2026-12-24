import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";

export async function listenOnLoopback(
  listener: (...args: Parameters<RequestListener>) => void | Promise<void>,
  port = 0,
) {
  let failure: { error: unknown } | undefined;
  const server = createServer((request, response) => {
    const handled = listener(request, response);
    void Promise.resolve(handled).catch((error: unknown) => {
      failure ??= { error };
      response.destroy();
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    async close() {
      if (!server.listening) return;
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      if (failure) throw failure.error;
    },
  };
}

// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer, type Server } from "node:http";
import type { KeeperStatus } from "./keeper.js";

/** GET /status returns the keeper state as JSON; GET /health returns 200 when healthy, 503 otherwise. */
export function startStatusServer(
  port: number,
  host: string,
  status: () => KeeperStatus,
): Promise<Server> {
  const server = createServer((req, res) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method !== "GET") return send(405, { error: "method not allowed" });
    const path = (req.url ?? "").split("?")[0];
    if (path === "/status") return send(200, status());
    if (path === "/health") {
      const s = status();
      return send(s.healthy ? 200 : 503, { healthy: s.healthy });
    }
    return send(404, { error: "not found" });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

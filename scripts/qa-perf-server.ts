/**
 * Dedicated HTTP server for `scripts/qa-perf.ts`: the two no-content egress
 * routes served through the real Node adapter in a separate process, so the
 * P99 client measurement is not distorted by running server and 200 clients
 * in one event loop. Prints `READY:<port>` once listening.
 */
import http from "node:http";
import type * as net from "node:net";
import { H3, noContent } from "../src/index.ts";
import { toNodeHandler } from "../src/_entries/node.ts";

const app = new H3({ silent: true });
app.get("/qa/perf/self", () => new Response(null, { status: 204 }));
app.get("/qa/perf/ready", () => noContent());

const server = http.createServer(toNodeHandler(app));
server.listen(0, "127.0.0.1", () => {
  const port = (server.address() as net.AddressInfo).port;
  console.log(`READY:${port}`);
});

import { createServer } from "node:http";
import { createStorage } from "./storage.js";
import { createShutdownHandler, isMainModule, runDispatch, runRecoverOutbox } from "./runtime.js";
import { UNITS, ROUTES } from "./wiring.gen.js";
import { env } from "./env.js";

const defaultStore = env.eventLogEnabled
  ? createStorage({ backend: env.storageBackend, dataDir: env.dataDir })
  : null;

export function dispatch(unitId, event, opts = {}) {
  return runDispatch(unitId, event, { store: defaultStore, ...opts });
}

export function recoverOutbox(store = defaultStore, opts = {}) {
  return runRecoverOutbox(store, opts);
}

function sendJson(res, statusCode, body) {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function parseIntParam(url, name, fallback) {
  const n = Number.parseInt(url.searchParams.get(name) ?? "", 10);
  return Number.isNaN(n) ? fallback : n;
}

const GET_ROUTES = {
  "/health": () => [200, { status: "ok" }],
  "/events/verify": () => {
    if (!defaultStore) return [200, { ok: true, count: 0, migrated: 0, headHash: null, states: {} }];
    const result = defaultStore.verify(UNITS);
    return [result.ok ? 200 : 500, result];
  },
  "/events": (url) => {
    if (!defaultStore) return [200, { count: 0, total: 0, nextCursor: null, events: [] }];
    const page = defaultStore.readPage({
      afterSeq: parseIntParam(url, "after", 0),
      limit: parseIntParam(url, "limit", 100),
    });
    return [200, { count: page.items.length, total: page.total, nextCursor: page.nextCursor, events: page.items }];
  },
};

const CELL_ROUTES = new Map(ROUTES.map((rt) => [`${rt.method} ${rt.path}`, rt]));

async function handleRequest(req, res) {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const builtin = req.method === "GET" ? GET_ROUTES[url.pathname] : undefined;
  try {
    if (builtin) {
      const [status, body] = builtin(url);
      return sendJson(res, status, body);
    }
    const cellRoute = CELL_ROUTES.get(`${req.method} ${url.pathname}`);
    if (cellRoute) {
      const result = await dispatch(cellRoute.unitId, { type: cellRoute.eventType });
      return sendJson(res, 200, result);
    }
    return sendJson(res, 404, { status: "not_found" });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message });
  }
}

const server = createServer(handleRequest);
if (isMainModule(import.meta.url, process.argv[1])) {
  server.listen(env.port, env.host, () => {
    const addr = server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : env.port;
    console.log(`Listening on http://${env.host}:${actualPort}`);
  });
}

const shutdown = createShutdownHandler(server, defaultStore);
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));

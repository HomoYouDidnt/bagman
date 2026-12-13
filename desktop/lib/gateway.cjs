// The one address Bagman talks to for its database and sign-ins, standing in for Supabase's own gateway (Kong).
//   /auth/v1/*  the app's sign-in service (built in)
//   /rest/v1/*  PostgREST, the data server, on this computer only
// Bagman's pages are built with a fixed address and a stand-in publishable key; this swaps the stand-in for this
// install's real key, so every install has its own keys and nothing secret is baked into the app.
const http = require("node:http");

const ALLOW_HEADERS = "authorization, apikey, content-type, x-client-info, x-supabase-api-version, prefer, accept-profile, content-profile, range, range-unit, accept, x-retry-count";
const EXPOSE_HEADERS = "content-range, content-location, location, x-total-count, x-supabase-api-version, preference-applied";
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer", "host"]);
const MAX_JSON = 1 << 20;

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_JSON) {
        reject(Object.assign(new Error("too big"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (!chunks.length) return resolve(null);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("bad json"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

// Headers with the stand-in key replaced by the real one (both where supabase-js puts it: apikey and Authorization).
function swapKeys(headers, placeholder, anonKey) {
  const out = { ...headers };
  if (out.apikey === placeholder) out.apikey = anonKey;
  if (out.authorization === `Bearer ${placeholder}`) out.authorization = `Bearer ${anonKey}`;
  if (!out.authorization && out.apikey) out.authorization = `Bearer ${out.apikey}`; // as Kong does, so PostgREST knows the role
  return out;
}

function proxy(req, res, headers, target, path) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (!HOP.has(k)) out[k] = v;
  const u = new URL(target);
  out.host = u.host;
  const up = http.request({ hostname: u.hostname, port: u.port || undefined, method: req.method, path: (u.pathname.replace(/\/$/, "") || "") + path, headers: out }, (r) => {
    const back = {};
    for (const [k, v] of Object.entries(r.headers)) if (!HOP.has(k) && !k.startsWith("access-control-")) back[k] = v;
    res.writeHead(r.statusCode ?? 502, { ...res.getHeaders(), ...back });
    r.pipe(res);
  });
  up.on("error", () => {
    if (!res.headersSent) send(res, 503, { code: "unavailable", msg: "Bagman's database isn't running yet. Give it a moment." });
    else res.destroy();
  });
  req.pipe(up);
}

function send(res, status, body, extra = {}) {
  const data = body == null ? "" : JSON.stringify(body);
  res.writeHead(status, { ...res.getHeaders(), ...(data ? { "content-type": "application/json; charset=utf-8" } : {}), "x-supabase-api-version": "2024-01-01", ...extra });
  res.end(data);
}

/**
 * opts.port            fixed port (the app is built with this address)
 * opts.origins()       the page origins allowed to call it from a browser (the app's own window)
 * opts.placeholder     the stand-in publishable key the app was built with
 * opts.anonKey/serviceKey   this install's keys
 * opts.auth            the sign-in service, with handle()
 * opts.rest            PostgREST's address (http://127.0.0.1:port)
 */
function createGateway(opts) {
  const keyOk = (k) => !!k && (k === opts.anonKey || k === opts.serviceKey);

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin && opts.origins().includes(origin)) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-expose-headers", EXPOSE_HEADERS);
      res.setHeader("vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      if (origin && opts.origins().includes(origin)) {
        res.setHeader("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS");
        res.setHeader("access-control-allow-headers", ALLOW_HEADERS);
        res.setHeader("access-control-max-age", "600");
      }
      res.writeHead(204);
      return res.end();
    }
    // A web page from anywhere else gets nothing, even with a key.
    if (origin && !opts.origins().includes(origin)) return send(res, 403, { code: "origin_not_allowed", msg: "Not allowed from this page." });

    const url = new URL(req.url ?? "/", "http://gateway.local");
    const headers = swapKeys(req.headers, opts.placeholder, opts.anonKey);
    try {
      if (url.pathname === "/health") return send(res, 200, { ok: true, mode: "embedded" });
      const isAuth = url.pathname === "/auth/v1" || url.pathname.startsWith("/auth/v1/");
      const isRest = url.pathname === "/rest/v1" || url.pathname.startsWith("/rest/v1/");
      if (!isAuth && !isRest) return send(res, 404, { code: "not_found", msg: "Not found" });
      // Like Kong: every call carries a key, except opening a one-time sign-in link.
      const openLink = isAuth && req.method === "GET" && url.pathname === "/auth/v1/verify";
      if (!openLink && !keyOk(headers.apikey)) return send(res, 401, { code: "no_api_key", msg: "Invalid API key" });

      if (isRest) {
        const rest = url.pathname.slice("/rest/v1".length) || "/";
        return proxy(req, res, headers, opts.rest, rest + url.search);
      }
      const body = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method ?? "") ? await readJson(req) : null;
      const r = await opts.auth.handle({
        method: req.method ?? "GET",
        path: url.pathname.slice("/auth/v1".length) || "/",
        query: Object.fromEntries(url.searchParams),
        headers,
        body,
      });
      return send(res, r.status, r.body, r.headers);
    } catch (e) {
      if (e && e.status) return send(res, e.status, { code: "bad_request", msg: e.message });
      opts.onError?.(e);
      return send(res, 500, { code: "unexpected_failure", msg: "Something went wrong in Bagman's sign-in service." });
    }
  });

  return {
    server,
    listen: () =>
      new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(opts.port, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      }),
    close: () => new Promise((r) => server.close(() => r())),
  };
}

module.exports = { createGateway, swapKeys };

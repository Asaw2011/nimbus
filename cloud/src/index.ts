// Nimbus cloud saves - the web version's backup of a user's OWN work, so a
// school computer that wipes the browser at logout loses nothing.
//
// Stores, per signed-in account, only what the app sends: flows ("round"),
// speech docs and a few settings ("blob"). The app keeps an allowlist and
// never sends library files or anything built from them; this server has no
// endpoint that asks for them. Every object lives under u/<account id>/, and
// a request can only ever touch its own account's prefix (the id comes from
// the verified login token, never from the request).
//
// API (all need `Authorization: Bearer <Supabase access token>`):
//   GET    /v1/items                 -> { items: Meta[], usedBytes, quotaBytes }
//   GET    /v1/items/:kind/:id       -> the stored (gzipped) bytes
//   PUT    /v1/items/:kind/:id       body = gzipped bytes; headers
//            x-updated-at (ms), x-hash (sha-256 of the uncompressed text)
//            -> 200 { meta } | 409 { meta } when the stored copy is newer
//   DELETE /v1/items/:kind/:id?updatedAt=ms  -> leaves a tombstone, so another
//            computer learns it was deleted instead of uploading it again

export interface Env {
  BUCKET: R2Bucket;
  CLOUD_MODE: string;
  SUPABASE_URL: string;
  SUPABASE_KEY: string;
  QUOTA_MB: string;
}

interface Meta {
  kind: string;
  id: string;
  updatedAt: number;
  hash: string;
  /** Stored (compressed) size in bytes. */
  size: number;
  deleted?: boolean;
}

const KINDS = new Set(["round", "blob"]);
const ID_RE = /^[A-Za-z0-9_-]{1,160}$/;
/** One flow or doc, compressed. The biggest real doc seen is ~3 MB gzipped. */
const MAX_ITEM_BYTES = 50 * 1024 * 1024;

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, x-updated-at, x-hash",
  "access-control-max-age": "86400",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS },
  });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/health") return json({ ok: true, mode: env.CLOUD_MODE });
    if (env.CLOUD_MODE !== "on") return json({ error: "off" }, 503);

    const who = await verifyToken((req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""), env);
    if (!who.ok) return json({ error: who.code }, 401);
    const prefix = `u/${who.sub}/`;

    if (url.pathname === "/v1/items" && req.method === "GET") {
      const items = await listItems(env, prefix);
      return json({
        items,
        usedBytes: items.reduce((n, m) => n + m.size, 0),
        quotaBytes: quotaBytes(env),
      });
    }

    const m = /^\/v1\/items\/([a-z]+)\/([^/]+)$/.exec(url.pathname);
    if (!m) return json({ error: "not_found" }, 404);
    const [, kind, id] = m;
    if (!KINDS.has(kind) || !ID_RE.test(id)) return json({ error: "bad_key" }, 400);
    const key = `${prefix}${kind}/${id}`;

    if (req.method === "GET") {
      const obj = await env.BUCKET.get(key);
      if (!obj || obj.customMetadata?.deleted === "1") return json({ error: "not_found" }, 404);
      return new Response(obj.body, {
        headers: { "content-type": "application/gzip", "cache-control": "no-store", ...CORS },
      });
    }

    if (req.method === "PUT") {
      const updatedAt = Number(req.headers.get("x-updated-at"));
      const hash = req.headers.get("x-hash") ?? "";
      if (!Number.isFinite(updatedAt) || !/^[0-9a-f]{64}$/.test(hash)) return json({ error: "bad_headers" }, 400);
      const len = Number(req.headers.get("content-length") ?? NaN);
      if (Number.isFinite(len) && len > MAX_ITEM_BYTES) return json({ error: "too_big" }, 413);
      const body = await req.arrayBuffer();
      if (body.byteLength > MAX_ITEM_BYTES) return json({ error: "too_big" }, 413);

      const current = await env.BUCKET.head(key);
      const cur = current ? metaOf(kind, id, current) : null;
      // Never let an older copy overwrite a newer one (another computer saved
      // later). The app then pulls the newer copy and keeps its own as a copy.
      if (cur && cur.updatedAt > updatedAt) return json({ meta: cur }, 409);
      if (cur && !cur.deleted && cur.hash === hash) return json({ meta: cur }); // nothing new

      const items = await listItems(env, prefix);
      const used = items.reduce((n, it) => n + (it.kind === kind && it.id === id ? 0 : it.size), 0);
      if (used + body.byteLength > quotaBytes(env)) return json({ error: "quota", usedBytes: used, quotaBytes: quotaBytes(env) }, 507);

      await env.BUCKET.put(key, body, {
        httpMetadata: { contentType: "application/gzip" },
        customMetadata: { updatedAt: String(updatedAt), hash },
      });
      return json({ meta: { kind, id, updatedAt, hash, size: body.byteLength } satisfies Meta });
    }

    if (req.method === "DELETE") {
      const updatedAt = Number(url.searchParams.get("updatedAt") ?? Date.now());
      const current = await env.BUCKET.head(key);
      if (current && metaOf(kind, id, current).updatedAt > updatedAt) return json({ meta: metaOf(kind, id, current) }, 409);
      await env.BUCKET.put(key, new Uint8Array(0), {
        customMetadata: { updatedAt: String(updatedAt), hash: "", deleted: "1" },
      });
      return json({ ok: true });
    }

    return json({ error: "method" }, 405);
  },
};

function quotaBytes(env: Env): number {
  return (Number(env.QUOTA_MB) || 500) * 1024 * 1024;
}

function metaOf(kind: string, id: string, o: R2Object): Meta {
  const md = o.customMetadata ?? {};
  return {
    kind,
    id,
    updatedAt: Number(md.updatedAt ?? 0),
    hash: md.hash ?? "",
    size: o.size,
    ...(md.deleted === "1" ? { deleted: true } : {}),
  };
}

async function listItems(env: Env, prefix: string): Promise<Meta[]> {
  const out: Meta[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.BUCKET.list({ prefix, cursor, limit: 1000, include: ["customMetadata"] });
    for (const o of page.objects) {
      const [kind, id] = o.key.slice(prefix.length).split("/");
      if (kind && id) out.push(metaOf(kind, id, o));
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out;
}

// ---- auth: verify a Supabase access token ----------------------------------
// Same check as relay/src/index.ts: the project's ES256 public key (JWKS) is
// fetched once and tokens are verified locally - no secret needed.

type Verdict = { ok: true; sub: string } | { ok: false; code: string };

let jwks: { keys: Array<JsonWebKey & { kid?: string }>; at: number } | null = null;
let jwksFetchedAt = 0;
const cryptoKeys = new Map<string, CryptoKey>();
const JWKS_TTL_MS = 60 * 60_000;
const JWKS_MIN_REFETCH_MS = 30_000;
const LEEWAY_S = 60;

async function verifyToken(token: string, env: Env): Promise<Verdict> {
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, code: "no_token" };
  let header: { alg?: string; kid?: string };
  let claims: { sub?: string; exp?: number; iss?: string; role?: string };
  try {
    header = JSON.parse(utf8(b64u(parts[0])));
    claims = JSON.parse(utf8(b64u(parts[1])));
  } catch {
    return { ok: false, code: "bad_token" };
  }
  const now = Date.now() / 1000;
  if (typeof claims.exp !== "number" || claims.exp + LEEWAY_S < now) return { ok: false, code: "expired" };
  if (claims.iss !== `${env.SUPABASE_URL}/auth/v1`) return { ok: false, code: "wrong_issuer" };
  if (claims.role !== "authenticated" || !claims.sub || !ID_RE.test(claims.sub)) return { ok: false, code: "not_signed_in" };

  if (header.alg === "ES256" && header.kid) {
    const key = await keyFor(header.kid, env);
    if (!key) return { ok: false, code: "unknown_key" };
    const good = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      b64u(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`),
    );
    return good ? { ok: true, sub: claims.sub } : { ok: false, code: "bad_signature" };
  }
  try {
    const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: env.SUPABASE_KEY, authorization: `Bearer ${token}` },
    });
    if (!r.ok) return { ok: false, code: "rejected_by_supabase" };
    const u = (await r.json()) as { id?: string };
    return u.id && ID_RE.test(u.id) ? { ok: true, sub: u.id } : { ok: false, code: "rejected_by_supabase" };
  } catch {
    return { ok: false, code: "auth_unreachable" };
  }
}

async function keyFor(kid: string, env: Env): Promise<CryptoKey | null> {
  const cached = cryptoKeys.get(kid);
  if (cached && jwks && Date.now() - jwks.at < JWKS_TTL_MS) return cached;
  const stale = !jwks || Date.now() - jwks.at > JWKS_TTL_MS;
  const missing = !jwks?.keys.some((k) => k.kid === kid);
  if ((stale || missing) && Date.now() - jwksFetchedAt > JWKS_MIN_REFETCH_MS) {
    jwksFetchedAt = Date.now();
    try {
      const r = await fetch(`${env.SUPABASE_URL}/auth/v1/.well-known/jwks.json`);
      if (r.ok) {
        const body = (await r.json()) as { keys?: Array<JsonWebKey & { kid?: string }> };
        jwks = { keys: body.keys ?? [], at: Date.now() };
        cryptoKeys.clear();
      }
    } catch {
      // Keep whatever we had.
    }
  }
  const jwk = jwks?.keys.find((k) => k.kid === kid);
  if (!jwk) return cached ?? null;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    cryptoKeys.set(kid, key);
    return key;
  } catch {
    return null;
  }
}

function b64u(s: string): Uint8Array {
  const b = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b + "===".slice((b.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function utf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

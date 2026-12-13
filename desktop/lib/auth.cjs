// Bagman desktop's sign-in service: the part of Supabase Auth (GoTrue) that Bagman uses, on the app's own Postgres.
// It answers supabase-js the way GoTrue does, so Bagman's code runs unchanged:
//   user:  POST /token (refresh_token, password), GET/PUT /user, POST /verify, POST /logout, GET /settings
//   admin: POST/GET /admin/users, GET/PUT/DELETE /admin/users/:id, POST /admin/generate_link
// No email is ever sent: on the desktop the app signs you in itself, with a one-time link it asks for here.
const { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } = require("node:crypto");
const { promisify } = require("node:util");
const jwt = require("./jwt.cjs");

const ACCESS_TTL = 3600; // seconds, like Supabase's default
const LINK_TTL_MIN = 60; // one-time links last an hour
const REUSE_SECONDS = 10; // two tabs refreshing at once both get through, like GoTrue's reuse interval
const sha = (s) => createHash("sha256").update(s).digest("hex");
const scryptAsync = promisify(scrypt);

class AuthError extends Error {
  constructor(status, code, msg) {
    super(msg);
    this.status = status;
    this.code = code;
  }
}

const iso = (d) => (d ? new Date(d).toISOString() : null);
function userJson(u) {
  return {
    id: u.id,
    aud: u.aud ?? "authenticated",
    role: u.role ?? "authenticated",
    email: u.email ?? "",
    email_confirmed_at: iso(u.email_confirmed_at),
    phone: u.phone ?? "",
    confirmed_at: iso(u.confirmed_at),
    last_sign_in_at: iso(u.last_sign_in_at),
    app_metadata: u.raw_app_meta_data ?? { provider: "email", providers: ["email"] },
    user_metadata: u.raw_user_meta_data ?? {},
    identities: [],
    created_at: iso(u.created_at),
    updated_at: iso(u.updated_at),
    is_anonymous: !!u.is_anonymous,
  };
}

// GoTrue merges metadata one level deep: a key set to null is removed.
function mergeMeta(old, updates) {
  const out = { ...(old ?? {}) };
  for (const [k, v] of Object.entries(updates ?? {})) {
    if (v === null) delete out[k];
    else out[k] = v;
  }
  return out;
}

async function hashPassword(pw) {
  const salt = randomBytes(16);
  const key = await scryptAsync(pw, salt, 32);
  return `scrypt$${salt.toString("base64")}$${key.toString("base64")}`;
}
async function checkPassword(pw, stored) {
  const m = /^scrypt\$([^$]+)\$([^$]+)$/.exec(stored ?? "");
  if (!m) return false; // other hashes (a copied Supabase bcrypt hash) can't be checked here
  const want = Buffer.from(m[2], "base64");
  const got = await scryptAsync(pw, Buffer.from(m[1], "base64"), want.length);
  return timingSafeEqual(got, want);
}

const validEmail = (e) => typeof e === "string" && /^[^\s@]+@[^\s@]+$/.test(e) && e.length <= 255;

function createAuth({ pool, secret, siteUrl }) {
  const issuer = `${siteUrl}/auth/v1`;

  const q = (text, values) => pool.query(text, values);
  const one = async (text, values) => (await q(text, values)).rows[0] ?? null;
  const userById = (id) => one("select * from auth.users where id = $1 and deleted_at is null", [id]);
  const userByEmail = (email) => one("select * from auth.users where lower(email) = lower($1) and deleted_at is null", [email]);

  async function createUser({ email, password, email_confirm, user_metadata, app_metadata }) {
    if (!validEmail(email)) throw new AuthError(400, "validation_failed", "Unable to validate email address: invalid format");
    if (await userByEmail(email)) throw new AuthError(422, "email_exists", "A user with this email address has already been registered");
    const pw = password ? await hashPassword(String(password)) : null;
    const app = { provider: "email", providers: ["email"], ...(app_metadata ?? {}) };
    return one(
      `insert into auth.users (email, encrypted_password, email_confirmed_at, raw_user_meta_data, raw_app_meta_data)
       values ($1, $2, $3, $4, $5) returning *`,
      [email, pw, email_confirm ? new Date() : null, user_metadata ?? {}, app],
    );
  }

  async function newRefreshToken(sessionId, parent = null) {
    const token = randomBytes(24).toString("base64url");
    await q("insert into auth.refresh_tokens (token_hash, session_id, parent) values ($1, $2, $3)", [sha(token), sessionId, parent]);
    return token;
  }

  function accessToken(user, sessionId, method) {
    const now = Math.floor(Date.now() / 1000);
    return jwt.sign(
      {
        aud: "authenticated",
        exp: now + ACCESS_TTL,
        iat: now,
        iss: issuer,
        sub: user.id,
        email: user.email ?? "",
        phone: user.phone ?? "",
        app_metadata: user.raw_app_meta_data ?? {},
        user_metadata: user.raw_user_meta_data ?? {},
        role: "authenticated",
        aal: "aal1",
        amr: [{ method, timestamp: now }],
        session_id: sessionId,
        is_anonymous: !!user.is_anonymous,
      },
      secret,
    );
  }

  function sessionJson(user, sessionId, refresh, method) {
    const now = Math.floor(Date.now() / 1000);
    return {
      access_token: accessToken(user, sessionId, method),
      token_type: "bearer",
      expires_in: ACCESS_TTL,
      expires_at: now + ACCESS_TTL,
      refresh_token: refresh,
      user: userJson(user),
    };
  }

  async function startSession(user, method) {
    const s = await one("insert into auth.sessions (user_id) values ($1) returning id", [user.id]);
    const fresh = await one("update auth.users set last_sign_in_at = now() where id = $1 returning *", [user.id]);
    return sessionJson(fresh, s.id, await newRefreshToken(s.id), method);
  }

  // The signed-in user and session from a request's access token, or an error GoTrue would give.
  async function caller(headers) {
    const token = bearer(headers);
    const claims = jwt.verify(token, secret);
    if (!claims) throw new AuthError(401, "bad_jwt", "invalid JWT: unable to parse or verify signature, token is expired");
    if (claims.role !== "authenticated" || !claims.sub) throw new AuthError(403, "bad_jwt", "This endpoint requires a valid user token");
    if (claims.session_id && !(await one("select 1 from auth.sessions where id = $1", [claims.session_id])))
      throw new AuthError(403, "session_not_found", "Session from session_id claim in JWT does not exist");
    const user = await userById(claims.sub);
    if (!user) throw new AuthError(403, "user_not_found", "User from sub claim in JWT does not exist");
    return { user, claims };
  }
  function requireAdmin(headers) {
    const claims = jwt.verify(bearer(headers), secret) ?? jwt.verify(headers.apikey, secret);
    if (claims?.role !== "service_role") throw new AuthError(403, "not_admin", "User not allowed");
  }

  async function oneTimeLink(user, kind) {
    const tokenHash = randomBytes(28).toString("hex");
    const otp = String(randomInt(0, 1_000_000)).padStart(6, "0");
    await q("delete from auth.one_time_tokens where user_id = $1 and kind = $2", [user.id, kind]);
    await q("insert into auth.one_time_tokens (token_hash, user_id, kind) values ($1, $2, $3), ($4, $2, $3)", [
      sha(`hash:${tokenHash}`),
      user.id,
      kind,
      sha(`otp:${String(user.email).toLowerCase()}:${otp}`),
    ]);
    return { tokenHash, otp };
  }

  // Uses up a one-time link or code: both forms of the same link go together.
  async function spend(key) {
    const row = await one(
      `delete from auth.one_time_tokens where token_hash = $1 returning user_id, kind, created_at > now() - make_interval(mins => $2) as fresh`,
      [key, LINK_TTL_MIN],
    );
    if (!row || !row.fresh) throw new AuthError(403, "otp_expired", "Email link is invalid or has expired");
    await q("delete from auth.one_time_tokens where user_id = $1 and kind = $2", [row.user_id, row.kind]);
    return row;
  }

  async function verify(body) {
    let row;
    if (typeof body.token_hash === "string") row = await spend(sha(`hash:${body.token_hash}`));
    else if (typeof body.email === "string" && typeof body.token === "string") row = await spend(sha(`otp:${body.email.toLowerCase()}:${body.token.trim()}`));
    else throw new AuthError(400, "validation_failed", "Verify requires a token or a token hash");
    let user = await userById(row.user_id);
    if (!user) throw new AuthError(403, "user_not_found", "User not found");
    if (!user.email_confirmed_at) user = await one("update auth.users set email_confirmed_at = now() where id = $1 returning *", [user.id]);
    return startSession(user, "otp");
  }

  async function refresh(token) {
    if (typeof token !== "string" || !token) throw new AuthError(400, "validation_failed", "refresh_token required");
    const row = await one(
      `select r.*, s.user_id, extract(epoch from now() - coalesce(s.refreshed_at, r.created_at)) as since
         from auth.refresh_tokens r join auth.sessions s on s.id = r.session_id where r.token_hash = $1`,
      [sha(token)],
    );
    if (!row) throw new AuthError(400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
    if (row.revoked && Number(row.since) > REUSE_SECONDS) {
      // An old token came back: someone may have copied it, so end that sign-in, as GoTrue does.
      await q("delete from auth.sessions where id = $1", [row.session_id]);
      throw new AuthError(400, "refresh_token_already_used", "Invalid Refresh Token: Already Used");
    }
    const user = await userById(row.user_id);
    if (!user) throw new AuthError(400, "user_not_found", "User not found");
    await q("update auth.refresh_tokens set revoked = true where token_hash = $1", [row.token_hash]);
    await q("update auth.sessions set refreshed_at = now() where id = $1", [row.session_id]);
    return sessionJson(user, row.session_id, await newRefreshToken(row.session_id, row.token_hash), "token");
  }

  async function password(body) {
    const user = validEmail(body.email) ? await userByEmail(body.email) : null;
    if (!user || !(await checkPassword(String(body.password ?? ""), user.encrypted_password)))
      throw new AuthError(400, "invalid_credentials", "Invalid login credentials");
    return startSession(user, "password");
  }

  async function updateUser(user, body) {
    if (body.email && body.email !== user.email) throw new AuthError(422, "email_change_disabled", "Changing your email isn't available in the desktop app");
    const meta = body.data ? mergeMeta(user.raw_user_meta_data, body.data) : user.raw_user_meta_data;
    const pw = body.password ? await hashPassword(String(body.password)) : user.encrypted_password;
    return one("update auth.users set raw_user_meta_data = $2, encrypted_password = $3, updated_at = now() where id = $1 returning *", [user.id, meta, pw]);
  }

  async function adminUpdate(id, body) {
    const user = await userById(id);
    if (!user) throw new AuthError(404, "user_not_found", "User not found");
    if (body.email && !validEmail(body.email)) throw new AuthError(400, "validation_failed", "Unable to validate email address: invalid format");
    const banned = body.ban_duration === "none" ? null : body.ban_duration ? new Date("9999-01-01") : user.banned_until;
    return one(
      `update auth.users set email = $2, raw_user_meta_data = $3, raw_app_meta_data = $4, encrypted_password = $5,
         email_confirmed_at = $6, banned_until = $7, updated_at = now() where id = $1 returning *`,
      [
        id,
        body.email ?? user.email,
        body.user_metadata ? mergeMeta(user.raw_user_meta_data, body.user_metadata) : user.raw_user_meta_data,
        body.app_metadata ? mergeMeta(user.raw_app_meta_data, body.app_metadata) : user.raw_app_meta_data,
        body.password ? await hashPassword(String(body.password)) : user.encrypted_password,
        body.email_confirm ? (user.email_confirmed_at ?? new Date()) : user.email_confirmed_at,
        banned,
      ],
    );
  }

  async function generateLink(body) {
    const kinds = ["magiclink", "signup", "recovery", "invite"];
    if (!kinds.includes(body.type)) throw new AuthError(400, "validation_failed", "Only magic, signup, recovery and invite links are available here");
    let user = validEmail(body.email) ? await userByEmail(body.email) : null;
    if (!user) {
      if (body.type === "recovery") throw new AuthError(404, "user_not_found", "User with this email not found");
      user = await createUser({ email: body.email, password: body.password, user_metadata: body.data });
    }
    const { tokenHash, otp } = await oneTimeLink(user, body.type === "signup" ? "signup" : "magiclink");
    const redirect = typeof body.redirect_to === "string" ? body.redirect_to : siteUrl;
    return {
      ...userJson(user),
      action_link: `${issuer}/verify?token=${tokenHash}&type=${body.type}&redirect_to=${encodeURIComponent(redirect)}`,
      email_otp: otp,
      hashed_token: tokenHash,
      verification_type: body.type,
      redirect_to: redirect,
    };
  }

  // One request in, { status, body, headers } out. path is what follows /auth/v1.
  async function handle({ method, path, query, headers, body }) {
    const json = (status, data, extra) => ({ status, body: data, headers: extra });
    try {
      const m = method.toUpperCase();
      if (m === "GET" && (path === "/health" || path === "/")) return json(200, { version: "bagman-desktop", name: "bagman-auth" });
      if (m === "GET" && path === "/settings")
        return json(200, { external: { email: true, phone: false }, disable_signup: false, mailer_autoconfirm: true, phone_autoconfirm: false, sms_provider: "" });
      if (m === "GET" && path === "/.well-known/jwks.json") return json(200, { keys: [] });

      if (m === "POST" && path === "/token") {
        if (query.grant_type === "refresh_token") return json(200, await refresh(body?.refresh_token));
        if (query.grant_type === "password") return json(200, await password(body ?? {}));
        throw new AuthError(400, "validation_failed", "This sign-in method isn't available in the desktop app");
      }
      if (m === "POST" && path === "/verify") return json(200, await verify(body ?? {}));
      if (m === "GET" && path === "/verify") {
        // A one-time link opened in the app's window: sign in and hand the session to the page, as GoTrue does.
        const s = await verify({ token_hash: query.token });
        const to = new URL(typeof query.redirect_to === "string" && query.redirect_to.startsWith(siteUrl) ? query.redirect_to : siteUrl);
        const frag = new URLSearchParams({ access_token: s.access_token, refresh_token: s.refresh_token, expires_in: String(s.expires_in), expires_at: String(s.expires_at), token_type: "bearer", type: String(query.type ?? "magiclink") });
        return { status: 303, body: null, headers: { location: `${to.origin}${to.pathname}#${frag}` } };
      }
      if (m === "POST" && path === "/otp")
        throw new AuthError(422, "otp_disabled", "The desktop app signs you in by itself, so no code is sent. Close the window and open Bagman again.");
      if (path === "/user") {
        const { user } = await caller(headers);
        if (m === "GET") return json(200, userJson(user));
        if (m === "PUT") return json(200, userJson(await updateUser(user, body ?? {})));
      }
      if (m === "POST" && path === "/logout") {
        const { claims } = await caller(headers);
        const scope = query.scope ?? "global";
        if (scope === "local") await q("delete from auth.sessions where id = $1", [claims.session_id]);
        else if (scope === "others") await q("delete from auth.sessions where user_id = $1 and id <> $2", [claims.sub, claims.session_id]);
        else await q("delete from auth.sessions where user_id = $1", [claims.sub]);
        return json(204, null);
      }

      if (path.startsWith("/admin/")) {
        requireAdmin(headers);
        if (m === "POST" && path === "/admin/generate_link") return json(200, await generateLink(body ?? {}));
        if (path === "/admin/users") {
          if (m === "POST") return json(200, userJson(await createUser(body ?? {})));
          if (m === "GET") {
            const per = Math.min(Math.max(Number(query.per_page) || 50, 1), 1000);
            const page = Math.max(Number(query.page) || 1, 1);
            const rows = (await q("select * from auth.users where deleted_at is null order by created_at, id limit $1 offset $2", [per, (page - 1) * per])).rows;
            const total = Number((await one("select count(*) from auth.users where deleted_at is null")).count);
            return json(200, { aud: "authenticated", users: rows.map(userJson) }, { "x-total-count": String(total) });
          }
        }
        const id = /^\/admin\/users\/([0-9a-f-]{36})$/i.exec(path)?.[1];
        if (id) {
          if (m === "GET") {
            const u = await userById(id);
            if (!u) throw new AuthError(404, "user_not_found", "User not found");
            return json(200, userJson(u));
          }
          if (m === "PUT") return json(200, userJson(await adminUpdate(id, body ?? {})));
          if (m === "DELETE") {
            const u = await one("delete from auth.users where id = $1 returning *", [id]);
            if (!u) throw new AuthError(404, "user_not_found", "User not found");
            return json(200, userJson(u));
          }
        }
      }
      throw new AuthError(404, "not_found", "Not found");
    } catch (e) {
      if (e instanceof AuthError) return json(e.status, { code: e.code, error_code: e.code, msg: e.message });
      throw e;
    }
  }

  return { handle, createUser, generateLink };
}

function bearer(headers) {
  const h = headers.authorization ?? headers.Authorization;
  return typeof h === "string" && /^bearer /i.test(h) ? h.slice(7).trim() : null;
}

module.exports = { createAuth, AuthError, mergeMeta, hashPassword, checkPassword };

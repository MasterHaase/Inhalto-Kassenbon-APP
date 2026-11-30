// Anmeldung: zwei feste Benutzer aus Umgebungsvariablen, Sitzung als signiertes Cookie.
import { createHmac, timingSafeEqual, createHash, randomBytes } from "node:crypto";
import type { Context } from "@netlify/functions";
import { getDatabase } from "@netlify/database";

export const COOKIE = "kb_session";
const MAX_AGE_S = 180 * 24 * 3600; // 180 Tage angemeldet bleiben

function secret(): string {
  const s = Netlify.env.get("SESSION_SECRET");
  if (!s || s.length < 32) throw new Error("SESSION_SECRET fehlt oder ist zu kurz");
  return s;
}

export function users(): { name: string; pass: string }[] {
  const out: { name: string; pass: string }[] = [];
  for (const i of [1, 2, 3]) {
    const name = (Netlify.env.get(`USER${i}_NAME`) || "").trim().toLowerCase();
    const pass = Netlify.env.get(`USER${i}_PASSWORD`) || "";
    if (name && pass) out.push({ name, pass });
  }
  return out;
}

function safeEq(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

export function checkLogin(name: string, pass: string): string | null {
  const n = String(name || "").trim().toLowerCase();
  let ok: string | null = null;
  for (const u of users()) if (safeEq(u.name, n) && safeEq(u.pass, String(pass || ""))) ok = u.name;
  return ok;
}

function sign(payload: string): string {
  return createHmac("sha256", secret()).update(payload).digest("base64url");
}

export function makeSession(user: string): string {
  const exp = Math.floor(Date.now() / 1000) + MAX_AGE_S;
  const payload = Buffer.from(JSON.stringify({ u: user, e: exp })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

export function setSessionCookie(context: Context, user: string) {
  context.cookies.set({
    name: COOKIE, value: makeSession(user), httpOnly: true, secure: true, sameSite: "Lax", path: "/",
    expires: new Date(Date.now() + MAX_AGE_S * 1000),
  });
}

export function readSession(context: Context): string | null {
  const raw = context.cookies.get(COOKIE);
  if (!raw) return null;
  const [payload, sig] = raw.split(".");
  if (!payload || !sig) return null;
  if (!safeEq(sign(payload), sig)) return null;
  try {
    const { u, e } = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (typeof u !== "string" || typeof e !== "number" || e < Date.now() / 1000) return null;
    if (!users().some(x => x.name === u)) return null; // Benutzer wurde entfernt
    return u;
  } catch { return null; }
}

// Kurzbefehl-Schlüssel: "kb_" + 32 Zufallsbytes; gespeichert wird nur der SHA-256-Hash
export function newUploadToken(): { token: string; hash: string } {
  const token = "kb_" + randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

export async function userFromToken(req: Request): Promise<string | null> {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(kb_[A-Za-z0-9_-]{20,})$/);
  if (!m) return null;
  const db = getDatabase();
  const rows = await db.sql<{ username: string }>`UPDATE upload_tokens SET last_used = NOW() WHERE token_hash = ${hashToken(m[1])} RETURNING username`;
  const u = rows[0]?.username;
  return u && users().some(x => x.name === u) ? u : null;
}

export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
export const unauthorized = () => json({ error: "Bitte anmelden." }, 401);

// Schutz gegen fremde Seiten, die im Namen des Browsers schreiben wollen
export function sameOrigin(req: Request): boolean {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const o = req.headers.get("origin");
  if (!o) return true; // z. B. Kurzbefehl ohne Browser
  try { return new URL(o).host === new URL(req.url).host; } catch { return false; }
}

// Anmeldung und Kundenkonten
// - Jede Firma (Mandant, Tabelle tenants) hat ihre eigenen Daten; jede Anfrage ist auf eine Firma beschränkt.
// - Benutzer stehen in der Tabelle users (E-Mail + Passwort, scrypt-Hash).
// - Die bisherigen festen Logins aus den Umgebungsvariablen (USER1_NAME …) gehören zur ersten Firma "hotel".
// - Sitzung als signiertes Cookie (HMAC).
import { createHmac, timingSafeEqual, createHash, randomBytes, scryptSync } from "node:crypto";
import type { Context } from "@netlify/functions";
import { dbx } from "./db.mts";

export const COOKIE = "kb_session";
const MAX_AGE_S = 90 * 24 * 3600; // 90 Tage angemeldet bleiben
export const LEGACY_TENANT = "hotel";

export type Who = {
  uid: string;          // Benutzer-ID (bei festen Logins "env:<name>")
  name: string;         // Anzeigename bzw. E-Mail
  tenant: string;       // Firma
  tenantName: string;
  role: "inhaber" | "mitglied";
  admin: boolean;       // Betreiber der App (Kundenverwaltung)
  gesperrt: boolean;    // Firma gesperrt (z. B. nicht bezahlt) oder Demo abgelaufen
  demo: boolean;        // Demo-Firma: Beispielbelege, kein Versand nach außen
};

function secret(): string {
  const s = Netlify.env.get("SESSION_SECRET");
  if (!s || s.length < 32) throw new Error("SESSION_SECRET fehlt oder ist zu kurz");
  return s;
}

export function envUsers(): { name: string; pass: string }[] {
  const out: { name: string; pass: string }[] = [];
  for (const i of [1, 2, 3]) {
    const name = (Netlify.env.get(`USER${i}_NAME`) || "").trim().toLowerCase();
    const pass = Netlify.env.get(`USER${i}_PASSWORD`) || "";
    if (name && pass) out.push({ name, pass });
  }
  return out;
}

// Betreiber: SUPERADMINS (Komma-Liste aus Namen/E-Mails), sonst der erste feste Login
function superadmins(): string[] {
  const s = (Netlify.env.get("SUPERADMINS") || "").split(",").map(x => x.trim().toLowerCase()).filter(Boolean);
  if (s.length) return s;
  const u1 = envUsers()[0]; return u1 ? [u1.name] : [];
}

function safeEq(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

/* ---------- Passwörter ---------- */
export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const h = scryptSync(pw, salt, 32, { N: 16384, r: 8, p: 1 });
  return `s1$${salt.toString("base64url")}$${h.toString("base64url")}`;
}
export function verifyPassword(pw: string, stored: string): boolean {
  const [v, s, h] = String(stored || "").split("$");
  if (v !== "s1" || !s || !h) return false;
  const want = Buffer.from(h, "base64url");
  const got = scryptSync(String(pw || ""), Buffer.from(s, "base64url"), want.length, { N: 16384, r: 8, p: 1 });
  return timingSafeEqual(want, got);
}
export function newPassword(): string {
  // gut lesbar, ohne verwechselbare Zeichen
  const a = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const b = randomBytes(12); let s = "";
  for (let i = 0; i < 12; i++) s += a[b[i] % a.length];
  return s.slice(0, 4) + "-" + s.slice(4, 8) + "-" + s.slice(8);
}
export const newId = (n = 12) => randomBytes(n).toString("hex");
export const normEmail = (e: unknown) => String(e || "").trim().toLowerCase();
export const validEmail = (e: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) && e.length <= 200;

/* ---------- Anmelden ---------- */
// Gibt die Benutzer-ID zurück (feste Logins: "env:<name>") oder null
// Sperre nach Fehlversuchen: ab 5 Fehlern 15 Minuten, ab 10 Fehlern 1 Stunde
export async function loginGesperrt(name: string): Promise<number> {
  const r = (await dbx().sql`SELECT gesperrt_bis FROM login_fail WHERE name = ${normEmail(name)}`)[0];
  const t = r?.gesperrt_bis ? new Date(r.gesperrt_bis).getTime() - Date.now() : 0;
  return t > 0 ? Math.ceil(t / 60000) : 0;
}
export async function loginFehler(name: string) {
  const n = normEmail(name).slice(0, 200); if (!n) return;
  await dbx().sql`INSERT INTO login_fail (name, n) VALUES (${n}, 1)
    ON CONFLICT (name) DO UPDATE SET n = CASE WHEN login_fail.updated_at < NOW() - INTERVAL '1 day' THEN 1 ELSE login_fail.n + 1 END, updated_at = NOW(),
      gesperrt_bis = CASE WHEN login_fail.n + 1 >= 10 THEN NOW() + INTERVAL '1 hour' WHEN login_fail.n + 1 >= 5 THEN NOW() + INTERVAL '15 minutes' ELSE NULL END`;
}
export async function loginOk(name: string) { await dbx().sql`DELETE FROM login_fail WHERE name = ${normEmail(name)}`; }

export async function checkLogin(name: string, pass: string): Promise<string | null> {
  const n = normEmail(name);
  let ok: string | null = null;
  for (const u of envUsers()) if (safeEq(u.name, n) && safeEq(u.pass, String(pass || ""))) ok = "env:" + u.name;
  if (ok) return ok;
  if (!n.includes("@")) return null;
  const db = dbx();
  const rows = await db.sql`SELECT id, pw_hash, disabled FROM users WHERE email = ${n}`;
  const u = rows[0];
  if (!u) { verifyPassword(String(pass || ""), "s1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"); return null; } // gleiche Rechenzeit
  if (u.disabled || !verifyPassword(String(pass || ""), u.pw_hash)) return null;
  await db.sql`UPDATE users SET last_login = NOW() WHERE id = ${u.id}`;
  return u.id;
}

function sign(payload: string): string {
  return createHmac("sha256", secret()).update(payload).digest("base64url");
}
// Sitzungsversion: wird beim Passwortwechsel oder „Überall abmelden“ erhöht, ältere Cookies gelten dann nicht mehr
export async function sessionVer(uid: string): Promise<number> {
  const r = (await dbx().sql`SELECT ver FROM session_ver WHERE uid = ${uid}`)[0]; return r ? Number(r.ver) : 0;
}
export async function bumpSessionVer(uid: string) {
  await dbx().sql`INSERT INTO session_ver (uid, ver) VALUES (${uid}, 1) ON CONFLICT (uid) DO UPDATE SET ver = session_ver.ver + 1`;
}
export function makeSession(uid: string, ver = 0): string {
  const exp = Math.floor(Date.now() / 1000) + MAX_AGE_S;
  const payload = Buffer.from(JSON.stringify({ u: uid, e: exp, v: ver })).toString("base64url");
  return `${payload}.${sign(payload)}`;
}
// Kurzlebiger Nachweis „Passwort war richtig, Code fehlt noch“ (5 Minuten, kein Login)
export function makeTicket(uid: string): string {
  const payload = Buffer.from(JSON.stringify({ t: uid, e: Math.floor(Date.now() / 1000) + 300 })).toString("base64url");
  return `${payload}.${sign("mfa:" + payload)}`;
}
export function readTicket(ticket: string): string | null {
  const [payload, sig] = String(ticket || "").split(".");
  if (!payload || !sig || !safeEq(sign("mfa:" + payload), sig)) return null;
  try { const { t, e } = JSON.parse(Buffer.from(payload, "base64url").toString()); return typeof t === "string" && e > Date.now() / 1000 ? t : null; } catch { return null; }
}
export async function setSessionCookie(context: Context, uid: string) {
  const ver = await sessionVer(uid);
  context.cookies.set({
    name: COOKIE, value: makeSession(uid, ver), httpOnly: true, secure: true, sameSite: "Lax", path: "/",
    expires: new Date(Date.now() + MAX_AGE_S * 1000),
  });
}

// Browser: Cookie. Apps (z. B. die Store-App) und andere Programme: Kopf "Authorization: Bearer <Sitzungsschlüssel>",
// den sie beim Anmelden mit {"client":"app"} bekommen. Kurzbefehl-Schlüssel (kb_…) sind keine Sitzung.
export function bearerSession(req?: Request): string | null {
  const m = (req?.headers.get("authorization") || "").match(/^Bearer\s+([A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})$/);
  return m ? m[1] : null;
}
function sessionUid(context: Context, req?: Request): { u: string; v: number } | null {
  const raw = context.cookies.get(COOKIE) || bearerSession(req);
  if (!raw) return null;
  const [payload, sig] = raw.split(".");
  if (!payload || !sig) return null;
  if (!safeEq(sign(payload), sig)) return null;
  try {
    const { u, e, v } = JSON.parse(Buffer.from(payload, "base64url").toString());
    if (typeof u !== "string" || typeof e !== "number" || e < Date.now() / 1000) return null;
    return { u, v: Number(v) || 0 };
  } catch { return null; }
}

// Benutzer + Firma zu einer Benutzer-ID laden (prüft, ob es ihn noch gibt)
export async function whoById(uid: string): Promise<Who | null> {
  const db = dbx();
  const admins = superadmins();
  if (uid.startsWith("env:")) {
    const name = uid.slice(4);
    if (!envUsers().some(x => x.name === name)) return null; // fester Login wurde entfernt
    const t = await db.sql`SELECT name, status FROM tenants WHERE id = ${LEGACY_TENANT}`;
    return { uid, name, tenant: LEGACY_TENANT, tenantName: t[0]?.name || "Hotel", role: "inhaber", admin: admins.includes(name), gesperrt: t[0]?.status === "gesperrt", demo: false };
  }
  const rows = await db.sql`SELECT u.id, u.email, u.name, u.role, u.disabled, u.tenant_id, t.name AS tname, t.status, t.demo, t.ablauf
    FROM users u JOIN tenants t ON t.id = u.tenant_id WHERE u.id = ${uid}`;
  const r = rows[0];
  if (!r || r.disabled) return null;
  const abgelaufen = !!r.ablauf && new Date(r.ablauf).getTime() < Date.now();
  return { uid: r.id, name: r.name || r.email, tenant: r.tenant_id, tenantName: r.tname, role: r.role === "inhaber" ? "inhaber" : "mitglied", admin: admins.includes(String(r.email).toLowerCase()), gesperrt: r.status === "gesperrt" || abgelaufen, demo: !!r.demo };
}

export async function readSession(context: Context, req?: Request): Promise<Who | null> {
  const s = sessionUid(context, req);
  if (!s) return null;
  if (s.v !== (await sessionVer(s.u))) return null; // abgemeldet durch Passwortwechsel oder „Überall abmelden“
  return await whoById(s.u);
}

/* ---------- Kurzbefehl-Schlüssel ---------- */
// "kb_" + 32 Zufallsbytes; gespeichert wird nur der SHA-256-Hash
export function newUploadToken(): { token: string; hash: string } {
  const token = "kb_" + randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

export async function userFromToken(req: Request): Promise<Who | null> {
  const h = req.headers.get("authorization") || "";
  const m = h.match(/^Bearer\s+(kb_[A-Za-z0-9_-]{20,})$/);
  if (!m) return null;
  const db = dbx();
  const rows = await db.sql`UPDATE upload_tokens SET last_used = NOW() WHERE token_hash = ${hashToken(m[1])} RETURNING username, tenant_id`;
  const r = rows[0];
  if (!r) return null;
  const uid = String(r.username).includes(":") || /^[a-f0-9]{24}$/.test(r.username) ? r.username : "env:" + r.username; // alte Schlüssel: nur Name
  const who = await whoById(uid);
  return who && who.tenant === r.tenant_id ? who : null;
}

/* ---------- Antworten ---------- */
export function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}
export const unauthorized = () => json({ error: "Bitte anmelden." }, 401);
export const gesperrt = () => json({ error: "Dieses Konto ist gesperrt. Bitte wende dich an den Anbieter der App." }, 402);
export const forbidden = () => json({ error: "Keine Berechtigung." }, 403);
export const demoNein = () => json({ error: "In der Demo ist das ausgeschaltet: Die Demo verschickt keine E-Mails und sendet nichts an DATEV oder andere Programme." }, 403);

// Schutz gegen fremde Seiten, die im Namen des Browsers schreiben wollen
export function sameOrigin(req: Request): boolean {
  if (req.method === "GET" || req.method === "HEAD") return true;
  const o = req.headers.get("origin");
  if (!o) return true; // z. B. Kurzbefehl ohne Browser
  try { return new URL(o).host === new URL(req.url).host; } catch { return false; }
}

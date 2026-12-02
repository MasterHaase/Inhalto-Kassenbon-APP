// Anmelden, Abmelden, „Wer bin ich?“, Passwort ändern und Schlüssel für den iPhone-Kurzbefehl
import type { Config, Context } from "@netlify/functions";
import { getDatabase } from "@netlify/database";
import { checkLogin, setSessionCookie, readSession, whoById, json, unauthorized, COOKIE, newUploadToken, sameOrigin, hashPassword, verifyPassword } from "../lib/auth.mts";

export default async (req: Request, context: Context) => {
  const action = context.params.action;
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);

  if (action === "login" && req.method === "POST") {
    let body: any = {};
    try { body = await req.json(); } catch {}
    const uid = await checkLogin(body.name ?? body.email, body.password);
    if (!uid) return json({ error: "E-Mail/Name oder Passwort falsch." }, 401);
    setSessionCookie(context, uid);
    const who = await whoById(uid);
    return json({ user: who?.name, firma: who?.tenantName, rolle: who?.role, admin: who?.admin, gesperrt: who?.gesperrt });
  }

  if (action === "logout" && req.method === "POST") {
    context.cookies.delete({ name: COOKIE, path: "/" });
    return json({ ok: true });
  }

  const who = await readSession(context);
  if (action === "me") return who ? json({ user: who.name, firma: who.tenantName, rolle: who.role, admin: who.admin, gesperrt: who.gesperrt }) : unauthorized();
  if (!who) return unauthorized();
  const db = getDatabase();

  // Eigenes Passwort ändern (nur Benutzer mit E-Mail-Login)
  if (action === "passwort" && req.method === "POST") {
    if (who.uid.startsWith("env:")) return json({ error: "Dieser Login wird in Netlify verwaltet. Lege dir unter „Team“ einen Login mit E-Mail an." }, 400);
    let b: any = {}; try { b = await req.json(); } catch {}
    const neu = String(b.neu || "");
    if (neu.length < 10) return json({ error: "Das neue Passwort braucht mindestens 10 Zeichen." }, 400);
    const r = await db.sql`SELECT pw_hash FROM users WHERE id = ${who.uid}`;
    if (!r[0] || !verifyPassword(String(b.alt || ""), r[0].pw_hash)) return json({ error: "Das bisherige Passwort stimmt nicht." }, 400);
    await db.sql`UPDATE users SET pw_hash = ${hashPassword(neu)} WHERE id = ${who.uid}`;
    return json({ ok: true });
  }

  if (who.gesperrt) return json({ error: "Dieses Konto ist gesperrt." }, 402);

  // Neuen Schlüssel für den Kurzbefehl erzeugen (wird nur einmal angezeigt)
  if (action === "token" && req.method === "POST") {
    let label = "iPhone";
    try { label = String((await req.json()).label || "iPhone").slice(0, 40); } catch {}
    const { token, hash } = newUploadToken();
    await db.sql`INSERT INTO upload_tokens (token_hash, username, label, tenant_id) VALUES (${hash}, ${who.uid}, ${label}, ${who.tenant})`;
    return json({ token });
  }
  // Alle Kurzbefehl-Schlüssel des Benutzers sperren
  if (action === "token" && req.method === "DELETE") {
    const legacy = who.uid.startsWith("env:") ? who.uid.slice(4) : who.uid;
    await db.sql`DELETE FROM upload_tokens WHERE tenant_id = ${who.tenant} AND (username = ${who.uid} OR username = ${legacy})`;
    return json({ ok: true });
  }
  return json({ error: "Unbekannte Aktion." }, 404);
};

export const config: Config = {
  path: "/api/session/:action",
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ["ip", "domain"] },
};

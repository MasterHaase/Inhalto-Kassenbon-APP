// Anmelden, Abmelden, „Wer bin ich?“, Passwort ändern und Schlüssel für den iPhone-Kurzbefehl
import type { Config, Context } from "@netlify/functions";
import { dbx } from "../lib/db.mts";
import { checkLogin, setSessionCookie, readSession, whoById, json, unauthorized, COOKIE, newUploadToken, sameOrigin, hashPassword, verifyPassword, loginGesperrt, loginFehler, loginOk, makeTicket, readTicket, bumpSessionVer, makeSession, sessionVer } from "../lib/auth.mts";

// Apps (z. B. Store-App) melden sich mit {"client":"app"} an und bekommen zusätzlich den Sitzungsschlüssel,
// den sie danach als "Authorization: Bearer <token>" mitschicken. Browser bekommen ihn nie zu sehen (nur Cookie).
const appToken = async (body: any, uid: string) => body?.client === "app" ? { token: makeSession(uid, await sessionVer(uid)) } : {};
import { mfaStatus, mfaStart, mfaCheck, mfaActivate, mfaOff } from "../lib/mfa.mts";

const antwort = async (who: any) => ({ user: who?.name, firma: who?.tenantName, firmaId: who?.tenant, demo: !!who?.demo, rolle: who?.role, admin: who?.admin, gesperrt: who?.gesperrt, mfa: who ? (await mfaStatus(who.uid)).aktiv : false, emailLogin: who ? !who.uid.startsWith("env:") : false });

export default async (req: Request, context: Context) => {
  const action = context.params.action;
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);

  if (action === "login" && req.method === "POST") {
    let body: any = {};
    try { body = await req.json(); } catch {}
    const name = String(body.name ?? body.email ?? "");
    const min = await loginGesperrt(name);
    if (min) return json({ error: `Zu viele Fehlversuche. Bitte in ${min} Minute${min === 1 ? "" : "n"} noch einmal versuchen.` }, 429);
    const uid = await checkLogin(name, body.password);
    if (!uid) { await loginFehler(name); return json({ error: "E-Mail/Name oder Passwort falsch." }, 401); }
    if ((await mfaStatus(uid)).aktiv) return json({ mfa: true, ticket: makeTicket(uid) }); // zweiter Schritt: Code
    await loginOk(name);
    await setSessionCookie(context, uid);
    return json({ ...(await antwort(await whoById(uid))), ...(await appToken(body, uid)) });
  }

  // Zweiter Schritt: Code aus der Authenticator-App oder Wiederherstellungscode
  if (action === "login2" && req.method === "POST") {
    let body: any = {};
    try { body = await req.json(); } catch {}
    const uid = readTicket(body.ticket);
    if (!uid) return json({ error: "Die Anmeldung ist abgelaufen. Bitte noch einmal mit Passwort anmelden." }, 401);
    const key = "mfa:" + uid;
    const min = await loginGesperrt(key);
    if (min) return json({ error: `Zu viele falsche Codes. Bitte in ${min} Minute${min === 1 ? "" : "n"} noch einmal versuchen.` }, 429);
    if (!(await mfaCheck(uid, body.code))) { await loginFehler(key); return json({ error: "Der Code stimmt nicht." }, 401); }
    await loginOk(key);
    await setSessionCookie(context, uid);
    return json({ ...(await antwort(await whoById(uid))), ...(await appToken(body, uid)) });
  }

  if (action === "logout" && req.method === "POST") {
    // Browser: Cookie löschen. App: Schlüssel einfach verwerfen (oder „ueberall-abmelden“ macht alle ungültig).
    context.cookies.delete({ name: COOKIE, path: "/" });
    return json({ ok: true });
  }

  const who = await readSession(context, req);
  if (action === "me") return who ? json(await antwort(who)) : unauthorized();
  if (!who) return unauthorized();
  const db = dbx();

  // Eigenes Passwort ändern (nur Benutzer mit E-Mail-Login)
  if (action === "passwort" && req.method === "POST") {
    if (who.uid.startsWith("env:")) return json({ error: "Dieser Login wird in Netlify verwaltet. Lege dir unter „Team“ einen Login mit E-Mail an." }, 400);
    let b: any = {}; try { b = await req.json(); } catch {}
    const neu = String(b.neu || "");
    if (neu.length < 10) return json({ error: "Das neue Passwort braucht mindestens 10 Zeichen." }, 400);
    const r = await db.sql`SELECT pw_hash FROM users WHERE id = ${who.uid}`;
    if (!r[0] || !verifyPassword(String(b.alt || ""), r[0].pw_hash)) return json({ error: "Das bisherige Passwort stimmt nicht." }, 400);
    await db.sql`UPDATE users SET pw_hash = ${hashPassword(neu)} WHERE id = ${who.uid}`;
    await bumpSessionVer(who.uid);              // alle anderen Geräte abmelden
    await setSessionCookie(context, who.uid);   // dieses Gerät bleibt angemeldet
    return json({ ok: true, ...(await appToken(b, who.uid)) });
  }

  // Auf allen Geräten abmelden (auch dieses)
  if (action === "ueberall-abmelden" && req.method === "POST") {
    await bumpSessionVer(who.uid);
    context.cookies.delete({ name: COOKIE, path: "/" });
    return json({ ok: true });
  }

  // Zwei-Faktor-Anmeldung einrichten / bestätigen / ausschalten
  if (action === "mfa-start" && req.method === "POST") {
    try { return json(await mfaStart(who.uid, who.name)); } catch (e: any) { return json({ error: e.message }, 400); }
  }
  if (action === "mfa-an" && req.method === "POST") {
    let b: any = {}; try { b = await req.json(); } catch {}
    if (!(await mfaCheck(who.uid, b.code, true))) return json({ error: "Der Code stimmt nicht. Bitte die Uhrzeit am Handy prüfen und den aktuellen Code eingeben." }, 400);
    const codes = await mfaActivate(who.uid);
    await bumpSessionVer(who.uid); await setSessionCookie(context, who.uid); // andere Geräte müssen sich neu anmelden
    return json({ ok: true, codes, ...(await appToken(b, who.uid)) });
  }
  if (action === "mfa-aus" && req.method === "POST") {
    let b: any = {}; try { b = await req.json(); } catch {}
    if (!(await mfaCheck(who.uid, b.code))) return json({ error: "Bitte zum Ausschalten einen gültigen Code eingeben." }, 400);
    await mfaOff(who.uid);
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

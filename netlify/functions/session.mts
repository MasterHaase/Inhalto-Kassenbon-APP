// Anmelden, Abmelden, „Wer bin ich?“ und Schlüssel für den iPhone-Kurzbefehl
import type { Config, Context } from "@netlify/functions";
import { getDatabase } from "@netlify/database";
import { checkLogin, setSessionCookie, readSession, json, unauthorized, COOKIE, newUploadToken, sameOrigin } from "../lib/auth.mts";

export default async (req: Request, context: Context) => {
  const action = context.params.action;
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);

  if (action === "login" && req.method === "POST") {
    let body: any = {};
    try { body = await req.json(); } catch {}
    const user = checkLogin(body.name, body.password);
    if (!user) return json({ error: "Name oder Passwort falsch." }, 401);
    setSessionCookie(context, user);
    return json({ user });
  }

  if (action === "logout" && req.method === "POST") {
    context.cookies.delete({ name: COOKIE, path: "/" });
    return json({ ok: true });
  }

  const user = readSession(context);
  if (action === "me") return user ? json({ user }) : unauthorized();
  if (!user) return unauthorized();

  // Neuen Schlüssel für den Kurzbefehl erzeugen (wird nur einmal angezeigt)
  if (action === "token" && req.method === "POST") {
    let label = "iPhone";
    try { label = String((await req.json()).label || "iPhone").slice(0, 40); } catch {}
    const { token, hash } = newUploadToken();
    const db = getDatabase();
    await db.sql`INSERT INTO upload_tokens (token_hash, username, label) VALUES (${hash}, ${user}, ${label})`;
    return json({ token });
  }
  // Alle Kurzbefehl-Schlüssel des Benutzers sperren
  if (action === "token" && req.method === "DELETE") {
    const db = getDatabase();
    await db.sql`DELETE FROM upload_tokens WHERE username = ${user}`;
    return json({ ok: true });
  }
  return json({ error: "Unbekannte Aktion." }, 404);
};

export const config: Config = {
  path: "/api/session/:action",
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ["ip", "domain"] },
};

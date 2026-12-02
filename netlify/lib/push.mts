// Pop-up-Mitteilungen (Web Push). Die VAPID-Schlüssel erzeugt die App beim ersten Bedarf selbst und
// speichert den privaten Schlüssel verschlüsselt in der Datenbank.
import webpush from "web-push";
import { createSign } from "node:crypto";
import { dbx } from "./db.mts";
import { seal, unseal } from "./geheim.mts";

let cache: { publicKey: string; privateKey: string } | null = null;
export async function vapid() {
  if (cache) return cache;
  const db = dbx();
  let row = (await db.sql`SELECT wert_enc FROM app_geheim WHERE name = 'vapid'`)[0];
  if (!row) {
    const k = webpush.generateVAPIDKeys();
    await db.sql`INSERT INTO app_geheim (name, wert_enc) VALUES ('vapid', ${seal(JSON.stringify(k))}) ON CONFLICT (name) DO NOTHING`;
    row = (await db.sql`SELECT wert_enc FROM app_geheim WHERE name = 'vapid'`)[0];
  }
  const k = JSON.parse(unseal(row.wert_enc) || "null");
  if (!k?.publicKey) throw new Error("VAPID-Schlüssel nicht lesbar");
  return (cache = k);
}

export async function pushAn(uid: string, nachricht: { title: string; body: string; url?: string }): Promise<number> {
  const db = dbx(); const k = await vapid();
  const abos = await db.sql`SELECT endpoint, p256dh, auth FROM push_abo WHERE uid = ${uid}`;
  let ok = 0;
  for (const a of abos) {
    if (String(a.endpoint).startsWith("fcm:")) { // Geräte der Store-App (iPhone/Android) über Firebase
      try { if (await fcmSenden(String(a.endpoint).slice(4), nachricht)) ok++; }
      catch (e: any) { if (e?.weg) await db.sql`DELETE FROM push_abo WHERE endpoint = ${a.endpoint}`; else console.error("fcm", e?.message); }
      continue;
    }
    try {
      await webpush.sendNotification({ endpoint: a.endpoint, keys: { p256dh: a.p256dh, auth: a.auth } }, JSON.stringify(nachricht),
        { vapidDetails: { subject: "mailto:info@inhalto.de", publicKey: k.publicKey, privateKey: k.privateKey }, TTL: 12 * 3600 });
      ok++;
    } catch (e: any) {
      if (e?.statusCode === 404 || e?.statusCode === 410) await db.sql`DELETE FROM push_abo WHERE endpoint = ${a.endpoint}`;
      else console.error("push", e?.statusCode, e?.body || e?.message);
    }
  }
  return ok;
}

// ---------- Store-App: Firebase Cloud Messaging (HTTP v1) ----------
// Dienstkonto-Schlüssel aus Firebase (JSON) als Umgebungsvariable FCM_SERVICE_ACCOUNT (JSON oder Base64)
// oder verschlüsselt in app_geheim unter dem Namen 'fcm'. Ohne Schlüssel gehen keine App-Mitteilungen raus.
let fcmKonto: { project_id: string; client_email: string; private_key: string } | null | undefined;
let fcmToken: { wert: string; bis: number } | null = null;
async function fcmDienstkonto() {
  if (fcmKonto !== undefined) return fcmKonto;
  let roh = Netlify.env.get("FCM_SERVICE_ACCOUNT") || "";
  if (!roh) { const row = (await dbx().sql`SELECT wert_enc FROM app_geheim WHERE name = 'fcm'`)[0]; roh = row ? unseal(row.wert_enc) || "" : ""; }
  if (roh && !roh.trim().startsWith("{")) roh = Buffer.from(roh, "base64").toString("utf8");
  try { const k = JSON.parse(roh); fcmKonto = k?.private_key && k?.client_email && k?.project_id ? k : null; } catch { fcmKonto = null; }
  return fcmKonto;
}
async function fcmZugang(k: { client_email: string; private_key: string }) {
  if (fcmToken && fcmToken.bis > Date.now() + 60_000) return fcmToken.wert;
  const jetzt = Math.floor(Date.now() / 1000);
  const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const kopf = b64({ alg: "RS256", typ: "JWT" });
  const inhalt = b64({ iss: k.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: jetzt, exp: jetzt + 3600 });
  const sig = createSign("RSA-SHA256").update(`${kopf}.${inhalt}`).sign(k.private_key).toString("base64url");
  const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: `${kopf}.${inhalt}.${sig}` }) });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error("FCM-Anmeldung fehlgeschlagen: " + (j.error_description || r.status));
  fcmToken = { wert: j.access_token, bis: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return fcmToken.wert;
}
async function fcmSenden(token: string, n: { title: string; body: string; url?: string }): Promise<boolean> {
  const k = await fcmDienstkonto(); if (!k) return false;
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${k.project_id}/messages:send`, {
    method: "POST", headers: { authorization: "Bearer " + (await fcmZugang(k)), "content-type": "application/json" },
    body: JSON.stringify({ message: { token, notification: { title: n.title, body: n.body }, data: { url: n.url || "/" },
      android: { priority: "high" }, apns: { payload: { aps: { sound: "default" } } } } }) });
  if (r.ok) return true;
  const t = await r.text();
  if (r.status === 404 || /UNREGISTERED|registration-token-not-registered/.test(t)) throw Object.assign(new Error("Gerät abgemeldet"), { weg: true });
  throw new Error(`FCM ${r.status}: ${t.slice(0, 200)}`);
}

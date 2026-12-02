// Pop-up-Mitteilungen (Web Push). Die VAPID-Schlüssel erzeugt die App beim ersten Bedarf selbst und
// speichert den privaten Schlüssel verschlüsselt in der Datenbank.
import webpush from "web-push";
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

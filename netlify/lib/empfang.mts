// Empfangsadresse je Firma (Weg 2): Rechnungen kommen per Mail an <kennung>@<EINGANG_DOMAIN> (Standard belege.inhalto.de).
// Brevo Inbound Parsing nimmt die Mail an und ruft /api/eingang/<EINGANG_GEHEIMNIS> mit den Mail-Daten auf (ohne Dateien,
// nur Download-Schlüssel). Der Webhook merkt sich die Mail, die Hintergrundfunktion lädt die Anhänge, liest sie mit der KI,
// legt Belege „Rechnung“ an (nie Kassenbuch) und sendet sie wie beim Postfach-Import einmal an DATEV Rechnungseingang.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { dbx } from "./db.mts";
import { pdfsAusSignatur } from "./mime.mts";
import { datei, einstellungenLesen, rechnungenSenden, ausschlussListe, ausgeschlossen, EMPFANG_ORDNER, type Lauf } from "./rechnungen.mts";

export const domain = () => (Netlify.env.get("EINGANG_DOMAIN") || "belege.inhalto.de").toLowerCase();
const brevoKey = () => Netlify.env.get("EINGANG_API_KEY") || Netlify.env.get("BREVO_API_KEY") || "";
export const empfangReady = () => !!(Netlify.env.get("EINGANG_GEHEIMNIS") && brevoKey());
export const adresse = (kennung: string) => `${kennung}@${domain()}`;

export const MAX_DATEI = 20_000_000;
export const MAX_ANHAENGE = 10;
export const MAILS_PRO_TAG = 150;     // Schutz vor Werbung/Missbrauch: mehr Mails je Firma und Tag werden nicht gelesen
export const SPAM_GRENZE = 5;

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const gleich = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

// Geheimnis im Pfad (und optional Bearer-Token, falls in Brevo eingestellt) prüfen
export function webhookOk(req: Request, geheimnis: string) {
  const soll = Netlify.env.get("EINGANG_GEHEIMNIS") || "";
  if (soll.length < 24 || !gleich(geheimnis || "", soll)) return false;
  const tok = Netlify.env.get("EINGANG_TOKEN") || "";
  if (tok && !gleich((req.headers.get("authorization") || "").replace(/^Bearer\s+/i, ""), tok)) return false;
  return true;
}

// Kennung: lesbarer Teil (aus dem Firmennamen) + Zufallsteil, damit niemand die Adresse erraten kann
const ZEICHEN = "abcdefghjkmnpqrstuvwxyz23456789";
export function kennungAus(name: string) {
  const lesbar = String(name || "").toLowerCase().replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
    .normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24).replace(/-+$/, "") || "firma";
  const z = [...randomBytes(5)].map(b => ZEICHEN[b % ZEICHEN.length]).join("");
  return `rechnung-${lesbar}-${z}`;
}

// Adressen aus dem Brevo-Eintrag (Recipients kann Text oder {Address} sein)
const addr = (x: any): string => String(typeof x === "string" ? x : x?.Address || x?.address || "").trim().toLowerCase().replace(/^.*<([^>]+)>.*$/, "$1");
export function empfaenger(item: any): string[] {
  const alle = [...(Array.isArray(item?.Recipients) ? item.Recipients : []), ...(Array.isArray(item?.To) ? item.To : []), ...(Array.isArray(item?.Cc) ? item.Cc : [])].map(addr);
  const d = "@" + domain();
  return [...new Set(alle.filter(a => a.endsWith(d)).map(a => a.slice(0, -d.length)).filter(k => /^[a-z0-9-]{3,64}$/.test(k)))];
}
const spam = (item: any) => Number(item?.SpamScore ?? item?.Spam?.Score ?? 0) || 0;

// Anhang brauchbar? PDF, Foto (JPEG/PNG, keine kleinen Logos) oder signierte Mail (p7m)
export function brauchbar(a: any) {
  const n = String(a?.Name || ""), ct = String(a?.ContentType || "").toLowerCase(), g = Number(a?.ContentLength || 0);
  if (!a?.DownloadToken || g > MAX_DATEI * 1.4) return false;
  if (ct.includes("pdf") || /\.pdf$/i.test(n) || /pkcs7-mime|\.p7m$/i.test(ct + " " + n)) return true;
  return /^image\/(jpeg|png)$/.test(ct) && !a?.ContentID && g > 40_000;
}

// Webhook: eine Mail annehmen und merken (schnell, ohne Dateien). Liefert die Firmen, für die ein Lauf starten soll.
export async function annehmen(item: any): Promise<string[]> {
  const db = dbx(), firmen: string[] = [];
  const kennungen = empfaenger(item); if (!kennungen.length) return firmen;
  const absender = addr(item?.From).slice(0, 120), betreff = String(item?.Subject || "").slice(0, 160);
  const id = String(item?.MessageId || (Array.isArray(item?.Uuid) ? item.Uuid[0] : item?.Uuid) || "");
  const eingang = !isNaN(Date.parse(item?.SentAtDate)) ? new Date(item.SentAtDate).toISOString() : new Date().toISOString();
  for (const k of kennungen.slice(0, 3)) {
    const e = (await db.sql`SELECT e.tenant_id, e.nur_absender FROM empfang e JOIN tenants t ON t.id = e.tenant_id WHERE e.kennung = ${k} AND e.aktiv AND COALESCE(t.status, '') <> 'gesperrt'`)[0];
    if (!e) continue; // unbekannte oder abgeschaltete Adresse: still verwerfen
    const tenant = e.tenant_id as string, key = sha(id || absender + "|" + betreff + "|" + eingang).slice(0, 40);
    const anh = (Array.isArray(item?.Attachments) ? item.Attachments : []).filter(brauchbar).slice(0, MAX_ANHAENGE)
      .map((a: any) => ({ name: String(a.Name || "Rechnung.pdf").slice(0, 120), typ: String(a.ContentType || "").slice(0, 60), groesse: Number(a.ContentLength || 0), token: String(a.DownloadToken).slice(0, 300) }));
    const liste = ausschlussListe(e.nur_absender);
    const heute = Number((await db.sql`SELECT COUNT(*) AS n FROM empfang_mail WHERE tenant_id = ${tenant} AND eingang > NOW() - INTERVAL '1 day'`)[0].n);
    const [status, info] = spam(item) >= SPAM_GRENZE ? ["spam", "Als Spam erkannt, nicht gelesen."]
      : liste.length && !ausgeschlossen(absender, liste) ? ["abgelehnt", "Absender steht nicht auf der Liste „nur diese Absender“."]
      : heute >= MAILS_PRO_TAG ? ["limit", `Mehr als ${MAILS_PRO_TAG} Mails an einem Tag: nicht gelesen. Bitte Rechnung von Hand hochladen.`]
      : !anh.length ? ["ohne_anhang", "Keine PDF im Anhang (z. B. nur ein Link zum Portal). Bitte die Rechnung im Portal herunterladen und in der App hochladen."]
      : ["neu", null];
    const r = await db.sql`INSERT INTO empfang_mail (tenant_id, msg_key, eingang, absender, betreff, status, anhaenge, info)
      VALUES (${tenant}, ${key}, ${eingang}, ${absender}, ${betreff}, ${status}, ${JSON.stringify(status === "neu" ? anh : [])}::jsonb, ${info})
      ON CONFLICT (tenant_id, msg_key) DO NOTHING RETURNING msg_key`;
    if (r.length && status === "neu") firmen.push(tenant);
  }
  return firmen;
}

async function laden(token: string): Promise<Uint8Array> {
  const r = await fetch(`https://api.brevo.com/v3/inbound/attachments/${encodeURIComponent(token)}`, { headers: { "api-key": brevoKey(), accept: "application/octet-stream" } });
  if (!r.ok) throw Object.assign(new Error("Anhang laden fehlgeschlagen (" + r.status + ")"), { status: r.status });
  const b = new Uint8Array(await r.arrayBuffer()); if (b.length > MAX_DATEI * 1.4) throw new Error("Anhang zu groß");
  return b;
}

// Hintergrund: offene Mails einer Firma verarbeiten, danach Rechnungen an DATEV senden
export async function empfangLauf(tenant: string, budgetMs = 8 * 60_000) {
  const db = dbx(), t0 = Date.now();
  const ich = await db.sql`UPDATE empfang SET laeuft_seit = NOW() WHERE tenant_id = ${tenant} AND (laeuft_seit IS NULL OR laeuft_seit < NOW() - INTERVAL '15 minutes') RETURNING tenant_id`;
  if (!ich.length) return "läuft schon";
  const lauf: Lauf = { neu: 0, doppelt: 0, uebersprungen: 0, fehler: 0, mails: 0, gesendet: 0, meldungen: [] };
  try {
    const pf = (await db.sql`SELECT ausschluss FROM postfach WHERE tenant_id = ${tenant}`)[0];
    // Mails an die Empfangsadresse sind immer neu: nie „schon in DATEV“ (senden_ab in der Vergangenheit)
    const cfg = { senden_ab: "2000-01-01T00:00:00Z", ausschluss: pf?.ausschluss || "" };
    const ein = await einstellungenLesen(tenant);
    const offen = await db.sql`SELECT msg_key, eingang, absender, betreff, versuche, anhaenge FROM empfang_mail WHERE tenant_id = ${tenant} AND status IN ('neu', 'fehler') AND versuche < 4 ORDER BY eingang LIMIT 50`;
    for (const m of offen) {
      if (Date.now() - t0 > budgetMs * 0.75) break;
      lauf.mails++;
      const vorher = lauf.neu, vorherDoppelt = lauf.doppelt; let nochmal = false, abgelaufen = false;
      const mail = { from: { emailAddress: { address: m.absender || "" } }, receivedDateTime: new Date(m.eingang).toISOString(), subject: m.betreff || "" };
      for (const a of (m.anhaenge || []) as any[]) {
        try {
          const roh = await laden(a.token);
          const p7m = /pkcs7-mime|\.p7m$/i.test(a.typ + " " + a.name);
          const dateien = p7m ? pdfsAusSignatur(roh) : [{ name: a.name, data: roh }];
          if (p7m && !dateien.length) lauf.meldungen.push("Signierte Mail ohne lesbare PDF übersprungen.");
          for (const d of dateien) if ((await datei(tenant, cfg, d.data, d.name, mail, EMPFANG_ORDNER, ein, lauf)) === "nochmal") nochmal = true;
        } catch (e: any) { if (e?.status === 404) abgelaufen = true; else nochmal = true; console.error("empfang anhang", e?.status || "", String(e?.message || "").slice(0, 80)); }
      }
      const versuche = (m.versuche || 0) + 1, belege = lauf.neu - vorher, doppelt = lauf.doppelt - vorherDoppelt;
      if (nochmal && versuche < 4) { lauf.fehler++; await db.sql`UPDATE empfang_mail SET status = 'fehler', versuche = ${versuche}, belege = belege + ${belege}, info = 'wird erneut versucht', updated_at = NOW() WHERE tenant_id = ${tenant} AND msg_key = ${m.msg_key}`; continue; }
      const info = abgelaufen ? "Anhang bei Brevo nicht mehr abrufbar. Bitte Rechnung von Hand hochladen."
        : nochmal ? "Konnte nach 4 Versuchen nicht gelesen werden. Bitte Rechnung von Hand hochladen."
        : belege ? `${belege} Rechnung${belege === 1 ? "" : "en"} angelegt` : doppelt ? "War schon in der App (doppelt)" : "Keine Rechnung im Anhang erkannt";
      if (abgelaufen || nochmal) lauf.meldungen.push(`Mail von ${m.absender || "?"}: ${info}`);
      // Download-Schlüssel nach der Verarbeitung löschen
      await db.sql`UPDATE empfang_mail SET status = 'fertig', versuche = ${versuche}, belege = belege + ${belege}, info = ${info}, anhaenge = '[]'::jsonb, updated_at = NOW() WHERE tenant_id = ${tenant} AND msg_key = ${m.msg_key}`;
    }
    try { await rechnungenSenden(tenant, Math.max(30_000, budgetMs - (Date.now() - t0)), lauf); }
    catch (e: any) { console.error("empfang senden", String(e?.message || "").slice(0, 120)); lauf.meldungen.push("Senden unterbrochen."); }
  } catch (e: any) { console.error("empfang lauf", String(e?.message || "").slice(0, 120)); lauf.meldungen.push("Lauf abgebrochen, neuer Versuch beim nächsten Mal."); }
  {
    const status = `${lauf.mails} Mails verarbeitet, ${lauf.neu} neue Rechnungen, ${lauf.doppelt} doppelt, ${lauf.uebersprungen} keine Rechnung, ${lauf.gesendet} an DATEV gesendet${lauf.fehler ? `, ${lauf.fehler} folgen später` : ""}${lauf.meldungen.length ? ". " + [...new Set(lauf.meldungen)].slice(0, 3).join(" ") : ""}`;
    await db.sql`UPDATE empfang SET laeuft_seit = NULL, zuletzt = NOW(), letzter_status = ${status.slice(0, 500)} WHERE tenant_id = ${tenant}`;
    return status;
  }
}

// Belegbilder der Kasse an die DATEV-Upload-Mailadresse (Belege online, Belegtyp Kasse) senden.
// Je Beleg genau eine Datei (PDF oder Bild), jeder Beleg nur einmal je Adresse. Grundlage ist der
// Kassenbuch-Stand, den die App ablegt (nur geprüfte Belege, nur Kasse).
import { PDFDocument } from "pdf-lib";
import { dbx } from "./db.mts";
import { holen } from "./speicher.mts";
import { mailReady, sendeMail, protokoll } from "./mail.mts";
import { versandLog } from "./rechnungen.mts";

const partKey = (id: string, n: number) => (n === 0 ? id : `${id}/p${n}`);
const MAX_MAIL = 15_000_000, MAX_ANH = 10;

async function datei(id: string, tenant: string): Promise<{ type: string; data: Uint8Array } | null> {
  const db = dbx();
  if (id.startsWith("db:")) {
    const d = (await db.sql`SELECT data FROM docs WHERE tenant_id = ${tenant} AND col = 'bilder' AND id = ${id.slice(3)} AND NOT deleted`)[0]?.data?.data;
    const m = /^data:([^;]+);base64,(.*)$/.exec(String(d || "")); return m ? { type: m[1], data: Buffer.from(m[2], "base64") } : null;
  }
  const f = (await db.sql`SELECT type, parts, complete FROM files WHERE id = ${id} AND tenant_id = ${tenant} AND deleted_at IS NULL`)[0];
  if (!f || !f.complete) return null;
  const teile: Uint8Array[] = [];
  for (let k = 0; k < f.parts; k++) { const b = await holen(partKey(id, k)); if (!b) return null; teile.push(new Uint8Array(b)); }
  return { type: f.type, data: Buffer.concat(teile) };
}

const sicher = (t: string) => String(t || "").normalize("NFKD").replace(/[^\w\- ]/g, "").trim().replace(/\s+/g, "-").slice(0, 40);
export function dateiname(d: any, ext: string) {
  const betrag = d.betrag != null ? Number(d.betrag).toFixed(2).replace(".", ",") : "0";
  return `${d.datum || "ohne-Datum"}_${sicher(d.haendler) || "Beleg"}_${betrag}EUR_Kasse.${ext}`;
}

// Eine Datei je Beleg: PDF-Original direkt, ein Bild direkt, mehrere Bilder als PDF
export async function belegDatei(d: any, tenant: string): Promise<{ name: string; data: Uint8Array } | null> {
  const ids: string[] = (d.bildIds || []).filter(Boolean);
  if (d.originalId && d.originalExt === "pdf") { const f = await datei(d.originalId, tenant); if (f) return { name: dateiname(d, "pdf"), data: f.data }; }
  const seiten = d.originalId && d.originalExt && d.originalExt !== "pdf" ? [d.originalId, ...ids.slice(1)] : ids;
  const dateien = []; for (const id of seiten) { const f = await datei(String(id), tenant); if (f) dateien.push(f); }
  if (!dateien.length) return null;
  if (dateien.length === 1 && /^image\/(jpeg|png)$/.test(dateien[0].type)) return { name: dateiname(d, dateien[0].type === "image/png" ? "png" : "jpg"), data: dateien[0].data };
  const pdf = await PDFDocument.create();
  for (const f of dateien) {
    try {
      if (f.type === "application/pdf") { const src = await PDFDocument.load(f.data); for (const p of await pdf.copyPages(src, src.getPageIndices())) pdf.addPage(p); continue; }
      const img = f.type === "image/png" ? await pdf.embedPng(f.data) : await pdf.embedJpg(f.data);
      const p = pdf.addPage([img.width, img.height]); p.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
    } catch (e) { console.error("datev pdf", e); }
  }
  if (!pdf.getPageCount()) return null;
  return { name: dateiname(d, "pdf"), data: await pdf.save() };
}

// Offene Belege senden (Zeitbudget). Ergebnis: gesendet, fehlend (ohne Bild), offen (Rest für den nächsten Lauf)
export async function datevSenden(tenant: string, budgetMs = 18000) {
  const t0 = Date.now(), db = dbx();
  const cfg = (await db.sql`SELECT * FROM datev_versand WHERE tenant_id = ${tenant}`)[0];
  if (!cfg?.email) return { gesendet: 0, fehlend: 0, offen: 0, fehler: "Keine DATEV-Upload-Adresse eingetragen." };
  if (!mailReady()) return { gesendet: 0, fehlend: 0, offen: 0, fehler: "Der E-Mail-Versand ist noch nicht eingerichtet." };
  const staende = await db.sql`SELECT daten FROM kassenbuch_stand WHERE tenant_id = ${tenant}`;
  const ids = new Set<string>();
  for (const s of staende) for (const b of s.daten?.buchungen || []) if (b?.belegId && b.datum && b.datum >= cfg.ab_datum) ids.add(String(b.belegId));
  const schon = new Set((await db.sql`SELECT beleg_id FROM datev_gesendet WHERE tenant_id = ${tenant} AND email = ${cfg.email}`).map((r: any) => r.beleg_id));
  const offenIds = [...ids].filter(i => !schon.has(i));
  const docs = offenIds.length ? await db.sql`SELECT id, data FROM docs WHERE tenant_id = ${tenant} AND col = 'belege' AND NOT deleted AND id = ANY(${offenIds})` : [];
  docs.sort((a: any, b: any) => String(a.data?.datum || "").localeCompare(String(b.data?.datum || "")));
  let gesendet = 0, fehlend = 0, i = 0, fehler = "";
  const fehlendListe: string[] = [];
  while (i < docs.length && Date.now() - t0 < budgetMs) {
    const anh: { name: string; data: Uint8Array; id: string; d?: any }[] = []; let groesse = 0;
    while (i < docs.length && anh.length < MAX_ANH && Date.now() - t0 < budgetMs) {
      const d = docs[i]; const f = await belegDatei(d.data || {}, tenant);
      if (!f) { fehlend++; if (fehlendListe.length < 5) fehlendListe.push(`${d.data?.datum || ""} ${d.data?.haendler || ""}`.trim()); i++; continue; }
      if (anh.length && groesse + f.data.length > MAX_MAIL) break;
      anh.push({ ...f, id: d.id, d: d.data }); groesse += f.data.length; i++;
    }
    if (!anh.length) continue;
    try {
      await sendeMail({ to: [cfg.email], subject: `Kasse: ${anh.length} Beleg${anh.length === 1 ? "" : "e"}`, text: "Belege aus der Inhalto Kassenbon-App (Kasse).", anhang: anh.map(a => ({ name: a.name, data: a.data })) });
      const am = new Date().toISOString();
      for (const a of anh) {
        await db.sql`INSERT INTO datev_gesendet (tenant_id, beleg_id, email, datei) VALUES (${tenant}, ${a.id}, ${cfg.email}, ${a.name}) ON CONFLICT DO NOTHING`;
        await db.sql`UPDATE docs SET data = data || ${JSON.stringify({ datevKasse: { am, an: cfg.email, datei: a.name } })}::jsonb, version = version + 1, seq = nextval('doc_seq'), updated_at = NOW()
          WHERE tenant_id = ${tenant} AND col = 'belege' AND id = ${a.id} AND NOT deleted`;
        await versandLog(tenant, { beleg_id: a.id, art: "kasse", an: cfg.email, datei: a.name, ok: true, info: "gesendet", belegdatum: a.d?.datum, name: a.d?.haendler, betrag: a.d?.betrag });
      }
      await protokoll(tenant, null, "datev", cfg.email, true, `${anh.length} Belege`);
      gesendet += anh.length;
    } catch (e: any) { fehler = e?.message || "Senden fehlgeschlagen"; await protokoll(tenant, null, "datev", cfg.email, false, fehler);
      for (const a of anh) await versandLog(tenant, { beleg_id: a.id, art: "kasse", an: cfg.email, datei: a.name, ok: false, info: fehler, belegdatum: a.d?.datum, name: a.d?.haendler, betrag: a.d?.betrag }).catch(() => {});
      break; }
  }
  const offen = fehler ? docs.length - gesendet - fehlend : docs.length - i;
  const status = fehler ? `Fehler: ${fehler}` : `${gesendet} gesendet${fehlend ? `, ${fehlend} ohne Bild` : ""}${offen ? `, ${offen} folgen` : ""}`;
  await db.sql`UPDATE datev_versand SET zuletzt = NOW(), letzter_status = ${status.slice(0, 250)}, offen = ${offen > 0 && !fehler} WHERE tenant_id = ${tenant}`;
  return { gesendet, fehlend, fehlendListe, offen, fehler };
}

// Belegbilder der Kasse an die DATEV-Upload-Mailadresse (Belege online, Belegtyp Kasse) senden.
// Je Beleg genau eine Datei (PDF oder Bild), jeder Beleg nur einmal je Adresse. Grundlage ist der
// Kassenbuch-Stand, den die App ablegt (nur geprüfte Belege, nur Kasse).
import { PDFDocument } from "pdf-lib";
import { dbx } from "./db.mts";
import { holen } from "./speicher.mts";
import { datevMailReady as mailReady, sendeDatevMail as sendeMail, protokoll } from "./mail.mts";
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
export function dateiname(d: any, ext: string, art = "Kasse") {
  const betrag = d.betrag != null ? Number(d.betrag).toFixed(2).replace(".", ",") : "0";
  return `${d.datum || "ohne-Datum"}_${sicher(d.haendler) || "Beleg"}_${betrag}EUR_${art}.${ext}`;
}

// Ein Bild (JPG/PNG) in ein einseitiges PDF verpacken; PDF bleibt, wie es ist
export async function alsPdf(data: Uint8Array, type: string): Promise<Uint8Array | null> {
  if (type === "application/pdf") return data;
  try { const pdf = await PDFDocument.create(); const img = type === "image/png" ? await pdf.embedPng(data) : await pdf.embedJpg(data);
    const p = pdf.addPage([img.width, img.height]); p.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height }); return await pdf.save(); } catch (e) { console.error("alsPdf", e); return null; }
}

// Eine Datei je Beleg, immer PDF: PDF-Original direkt, Bilder in ein PDF
export async function belegDatei(d: any, tenant: string, art = "Kasse"): Promise<{ name: string; data: Uint8Array } | null> {
  const ids: string[] = (d.bildIds || []).filter(Boolean);
  if (d.originalId && d.originalExt === "pdf") { const f = await datei(d.originalId, tenant); if (f) return { name: dateiname(d, "pdf", art), data: f.data }; }
  const seiten = d.originalId && d.originalExt && d.originalExt !== "pdf" ? [d.originalId, ...ids.slice(1)] : ids;
  const dateien = []; for (const id of seiten) { const f = await datei(String(id), tenant); if (f) dateien.push(f); }
  if (!dateien.length) return null;
  // DATEV Upload-Mail nimmt nur PDF oder TIFF an: Bilder immer als PDF senden
  const pdf = await PDFDocument.create();
  for (const f of dateien) {
    try {
      if (f.type === "application/pdf") { const src = await PDFDocument.load(f.data); for (const p of await pdf.copyPages(src, src.getPageIndices())) pdf.addPage(p); continue; }
      const img = f.type === "image/png" ? await pdf.embedPng(f.data) : await pdf.embedJpg(f.data);
      const p = pdf.addPage([img.width, img.height]); p.drawImage(img, { x: 0, y: 0, width: img.width, height: img.height });
    } catch (e) { console.error("datev pdf", e); }
  }
  if (!pdf.getPageCount()) return null;
  return { name: dateiname(d, "pdf", art), data: await pdf.save() };
}

const ZAHL: Record<string, string> = { ec: "EC-Karte", kreditkarte: "Kreditkarte", ueberweisung: "Ueberweisung", lastschrift: "Lastschrift", paypal: "PayPal", sonstig: "Bank" };

// Eine Art (Kasse oder Karte/Bank) an ihre Adresse senden. Jeder Beleg geht nur einmal raus:
// Kasse nie an die Rechnungseingang-Adresse und umgekehrt, Rechnungen aus dem Postfach haben ihren eigenen Weg.
async function teilSenden(tenant: string, art: "kasse" | "bank", email: string, ab: string, staende: any[], sperr: string[], t0: number, budgetMs: number, nur?: string[]) {
  const db = dbx(); const ids = new Map<string, any>();
  if (nur) { for (const id of nur) ids.set(String(id), {}); }
  else for (const s of staende) for (const b of (art === "kasse" ? s.daten?.buchungen : s.daten?.bank) || []) if (b?.belegId && b.datum && b.datum >= ab) ids.set(String(b.belegId), b);
  const adr = [email, ...sperr].filter(Boolean);
  const schon = new Set((await db.sql`SELECT beleg_id FROM datev_gesendet WHERE tenant_id = ${tenant} AND email = ANY(${adr})`).map((r: any) => r.beleg_id));
  const offenIds = [...ids.keys()].filter(i => !schon.has(i));
  let docs: any[] = offenIds.length ? await db.sql`SELECT id, data FROM docs WHERE tenant_id = ${tenant} AND col = 'belege' AND NOT deleted AND id = ANY(${offenIds})` : [];
  // Sicherheitsnetz: Rechnungen aus dem Postfach und Privatbelege nie über diesen Weg
  docs = docs.filter((d: any) => d.data?.belegtyp !== "rechnung" && !d.data?.datev?.status && !(art === "bank" && ["bar", "privatkarte"].includes(d.data?.zahlart))
    && !(nur && (d.data?.bereich === "privat" || d.data?.datevKasse || d.data?.datevBank)));
  docs.sort((a: any, b: any) => String(a.data?.datum || "").localeCompare(String(b.data?.datum || "")));
  let gesendet = 0, fehlend = 0, i = 0, fehler = "";
  const fehlendListe: string[] = [];
  const zusatz = (d: any, id: string) => art === "kasse" ? "Kasse" : (ZAHL[ids.get(id)?.zahlart] || ZAHL[d?.zahlart] || "Bank");
  while (i < docs.length && Date.now() - t0 < budgetMs) {
    const anh: { name: string; data: Uint8Array; id: string; d?: any }[] = []; let groesse = 0;
    while (i < docs.length && anh.length < MAX_ANH && Date.now() - t0 < budgetMs) {
      const d = docs[i]; const f = await belegDatei(d.data || {}, tenant, zusatz(d.data, d.id));
      if (!f) { fehlend++; if (fehlendListe.length < 5) fehlendListe.push(`${d.data?.datum || ""} ${d.data?.haendler || ""}`.trim()); i++; continue; }
      if (anh.length && groesse + f.data.length > MAX_MAIL) break;
      anh.push({ ...f, id: d.id, d: d.data }); groesse += f.data.length; i++;
    }
    if (!anh.length) continue;
    try {
      const titel = art === "kasse" ? "Kasse" : "Rechnungseingang";
      await sendeMail({ to: [email], subject: `${titel}: ${anh.length} Beleg${anh.length === 1 ? "" : "e"}`, text: `Belege aus der Inhalto Kassenbon-App (${art === "kasse" ? "Kasse" : "Karten- und Bankbelege, Rechnungseingang"}).`, anhang: anh.map(a => ({ name: a.name, data: a.data })) });
      const am = new Date().toISOString(), feld = art === "kasse" ? "datevKasse" : "datevBank";
      for (const a of anh) {
        await db.sql`INSERT INTO datev_gesendet (tenant_id, beleg_id, email, datei) VALUES (${tenant}, ${a.id}, ${email}, ${a.name}) ON CONFLICT DO NOTHING`;
        await db.sql`UPDATE docs SET data = data || ${JSON.stringify({ [feld]: { am, an: email, datei: a.name } })}::jsonb, version = version + 1, seq = nextval('doc_seq'), updated_at = NOW()
          WHERE tenant_id = ${tenant} AND col = 'belege' AND id = ${a.id} AND NOT deleted`;
        await versandLog(tenant, { beleg_id: a.id, art, an: email, datei: a.name, ok: true, info: "gesendet", belegdatum: a.d?.datum, name: a.d?.haendler, betrag: a.d?.betrag });
      }
      await protokoll(tenant, null, "datev", email, true, `${anh.length} Belege (${art})`);
      gesendet += anh.length;
    } catch (e: any) { fehler = e?.message || "Senden fehlgeschlagen"; await protokoll(tenant, null, "datev", email, false, fehler);
      for (const a of anh) await versandLog(tenant, { beleg_id: a.id, art, an: email, datei: a.name, ok: false, info: fehler, belegdatum: a.d?.datum, name: a.d?.haendler, betrag: a.d?.betrag }).catch(() => {});
      break; }
  }
  const offen = fehler ? docs.length - gesendet - fehlend : docs.length - i;
  return { gesendet, fehlend, fehlendListe, offen, fehler };
}

// Offene Belege senden (Zeitbudget): erst Kasse, dann Karten- und Bankbelege. Ergebnis je Art und gesamt
// nurBank: nur diese Belege an den Rechnungseingang (Abgleich mit DATEV-Konto), unabhängig vom Startdatum
export async function datevSenden(tenant: string, budgetMs = 18000, nurBank?: string[]) {
  const t0 = Date.now(), db = dbx();
  const cfg = (await db.sql`SELECT * FROM datev_versand WHERE tenant_id = ${tenant}`)[0];
  const leer = { gesendet: 0, fehlend: 0, fehlendListe: [] as string[], offen: 0, fehler: "" };
  if (!cfg?.email && !cfg?.bank_email) return { ...leer, fehler: "Keine DATEV-Upload-Adresse eingetragen." };
  if (!mailReady()) return { ...leer, fehler: "Der E-Mail-Versand ist noch nicht eingerichtet." };
  const staende = await db.sql`SELECT daten FROM kassenbuch_stand WHERE tenant_id = ${tenant}`;
  let re: string | null = null; try { re = (await db.sql`SELECT datev_email FROM postfach WHERE tenant_id = ${tenant}`)[0]?.datev_email || null; } catch {}
  if (nurBank) {
    if (!cfg.bank_email) return { ...leer, fehler: "Keine Adresse Rechnungseingang eingetragen (Belege an DATEV, Feld Rechnungseingang)." };
    const r = await teilSenden(tenant, "bank", cfg.bank_email, "", staende, [cfg.email, re], t0, budgetMs, nurBank.slice(0, 500));
    return { ...r, fehlendListe: r.fehlendListe.slice(0, 5), kasse: 0, bank: r.gesendet };
  }
  const kasse = cfg.email ? await teilSenden(tenant, "kasse", cfg.email, cfg.ab_datum, staende, [cfg.bank_email, re], t0, budgetMs) : { ...leer };
  const bank = cfg.bank_email && !kasse.fehler && !kasse.offen ? await teilSenden(tenant, "bank", cfg.bank_email, cfg.bank_ab || cfg.ab_datum, staende, [cfg.email], t0, budgetMs)
    : { ...leer, offen: cfg.bank_email && !kasse.fehler ? 1 : 0 };
  const fehler = kasse.fehler || bank.fehler, offen = kasse.offen + bank.offen, gesendet = kasse.gesendet + bank.gesendet, fehlend = kasse.fehlend + bank.fehlend;
  const teil = (n: string, r: any) => `${n} ${r.gesendet} gesendet${r.fehlend ? `, ${r.fehlend} ohne Bild` : ""}`;
  const status = fehler ? `Fehler: ${fehler}` : [cfg.email ? teil("Kasse", kasse) : "", cfg.bank_email ? teil("Karte/Bank", bank) : ""].filter(Boolean).join(" · ") + (offen ? `, weitere folgen` : "");
  await db.sql`UPDATE datev_versand SET zuletzt = NOW(), letzter_status = ${status.slice(0, 250)}, offen = ${offen > 0 && !fehler} WHERE tenant_id = ${tenant}`;
  return { gesendet, fehlend, fehlendListe: [...kasse.fehlendListe, ...bank.fehlendListe].slice(0, 5), offen, fehler, kasse: kasse.gesendet, bank: bank.gesendet };
}

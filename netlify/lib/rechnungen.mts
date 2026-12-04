// Lieferantenrechnungen: aus dem Postfach holen (nur lesen), auslesen, als Beleg anlegen und neue Rechnungen
// einmalig an die DATEV-Upload-Adresse „Rechnungseingang“ senden.
// Regeln:
// - Mails, die vor „senden_ab“ eingegangen sind (oder solange senden_ab leer ist), gelten als schon in DATEV
//   (bisheriger Ablauf). Diese Rechnungen werden nur zum Vorkontieren übernommen und nie gesendet.
// - Absender aus der Ausschlussliste gehen nie an DATEV (z. B. Lieferanten, die selbst an DATEV liefern).
// - Jede Datei nur einmal (Prüfsumme), jede Rechnung nur einmal (Lieferant + Rechnungsnummer).
// - Versand je Beleg und Adresse höchstens einmal (Eintrag vor dem Senden, bei Fehler wieder entfernt).
import { createHash, randomBytes } from "node:crypto";
import { dbx } from "./db.mts";
import { ablegen, holen } from "./speicher.mts";
import { seal, unseal } from "./geheim.mts";
import { datevMailReady as mailReady, sendeDatevMail as sendeMail, protokoll } from "./mail.mts";
import { erneuern, basis, ordnerFinden, mails, anhaenge, anhangLaden, GraphFehler, graphReady } from "./graph.mts";
import { pdfsAusSignatur } from "./mime.mts";
import { alsPdf } from "./datev-upload.mts";
import { rechnungLesen, type Rechnung } from "./ki.mts";

const MAX_DATEI = 20_000_000;
const SENDEN_ARTEN = new Set(["rechnung", "gutschrift"]);
export const normNr = (s: unknown) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "").replace(/^0+/, "");
export const normName = (s: unknown) => String(s || "").toLowerCase().normalize("NFKD").replace(/[^a-z0-9]/g, "").slice(0, 24);
const str = (v: any, n: number) => typeof v === "string" && v.trim() ? v.trim().slice(0, n) : null;
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const art = (b: Uint8Array): string | null =>
  b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46 ? "application/pdf" :
  b[0] === 0xff && b[1] === 0xd8 ? "image/jpeg" : b[0] === 0x89 && b[1] === 0x50 ? "image/png" : null;
export const ausschlussListe = (s: unknown) => String(s || "").split(/[\s,;]+/).map(x => x.trim().toLowerCase()).filter(x => /^[^@\s]*@?[^@\s]+\.[a-z]{2,}$/.test(x)).slice(0, 100);
export function ausgeschlossen(absender: string, liste: string[]) {
  const a = absender.toLowerCase(); return liste.some(x => x.includes("@") ? a === x : a.endsWith("@" + x) || a.endsWith("." + x));
}

async function patchBeleg(tenant: string, id: string, felder: Record<string, unknown>) {
  await dbx().sql`UPDATE docs SET data = data || ${JSON.stringify(felder)}::jsonb, version = version + 1, seq = nextval('doc_seq'), updated_at = NOW(), updated_by = 'postfach'
    WHERE tenant_id = ${tenant} AND col = 'belege' AND id = ${id} AND NOT deleted`;
}
export async function versandLog(tenant: string, e: { beleg_id: string | null; art: string; an: string; datei?: string | null; ok: boolean; info?: string; belegdatum?: string | null; name?: string | null; betrag?: number | null }) {
  await dbx().sql`INSERT INTO versand_log (tenant_id, beleg_id, art, an, datei, ok, info, belegdatum, name, betrag)
    VALUES (${tenant}, ${e.beleg_id}, ${e.art}, ${e.an.slice(0, 200)}, ${e.datei?.slice(0, 200) || null}, ${e.ok}, ${(e.info || "").slice(0, 300)}, ${e.belegdatum || null}, ${e.name?.slice(0, 80) || null}, ${e.betrag ?? null})`;
}

export const EMPFANG_ORDNER = "Empfangsadresse"; // mail.ordner bei Rechnungen, die an die Empfangsadresse der Firma kamen

export async function einstellungenLesen(tenant: string) {
  const rows = await dbx().sql`SELECT id, data FROM docs WHERE tenant_id = ${tenant} AND col = 'einstellungen' AND id IN ('datev', 'lieferanten') AND NOT deleted`;
  const datev = rows.find((r: any) => r.id === "datev")?.data || {}, lief = rows.find((r: any) => r.id === "lieferanten")?.data || {};
  return { skr: datev.skr === "SKR04" ? "SKR04" : "SKR03", lief: lief as Record<string, any> };
}

// Beleg aus einer gelesenen Rechnung anlegen
function belegDaten(r: Rechnung, x: { fileId: string; type: string; name: string; absender: string; betreff: string; eingang: string; ordner: string; inDatev: string | null; ausgeschl: boolean; lief: Record<string, any> }) {
  // gemerkte Kontierung je Lieferant (Name oder Absenderadresse), von der App beim Speichern abgelegt
  const m0 = (normName(r.lieferant) ? x.lief["l_" + normName(r.lieferant)] : null) || x.lief["l_@" + x.absender.toLowerCase()] || null;
  const merk = m0 && typeof m0 === "object" ? { name: str(m0.name, 60), konto: /^\d{4,8}$/.test(m0.konto || "") ? m0.konto : null, kreditor: /^\d{4,9}$/.test(m0.kreditor || "") ? m0.kreditor : null,
    kategorie: typeof m0.kategorie === "string" ? m0.kategorie.slice(0, 40) : null, zahlart: ["ueberweisung", "lastschrift", "ec", "kreditkarte"].includes(m0.zahlart) ? m0.zahlart : null } : null;
  let zahlart = r.zahlart === "ueberweisung" || r.zahlart === "lastschrift" ? r.zahlart : r.zahlart === "kreditkarte" || r.zahlart === "ec" ? r.zahlart : r.zahlart === "unbekannt" ? (merk?.zahlart || "ueberweisung") : "sonstig";
  const unsicher = [...r.unsicher]; const hinweise: string[] = [];
  if (r.zahlart === "bar") { zahlart = "sonstig"; unsicher.push("zahlart"); hinweise.push("Laut Rechnung bar bezahlt: gehört ins Kassenbuch. Bitte prüfen, ob der Bon schon in der App ist."); }
  if (r.zahlart === "unbekannt" && !merk?.zahlart) unsicher.push("zahlart");
  if (r.dokumentart === "gutschrift") hinweise.push("Gutschrift.");
  if (r.hinweis) hinweise.push(r.hinweis);
  const datev = x.ausgeschl ? { status: "nein", info: "Absender steht auf der Liste „nie an DATEV“." }
    : x.inDatev ? { status: "bereits", info: x.inDatev }
    : { status: "wartet", info: "Wird nach dem Auslesen an DATEV gesendet." };
  return {
    erstellt: Date.now(), belegtyp: "rechnung", dokumentart: r.dokumentart, status: "fertig", geprueft: false,
    haendler: merk?.name || r.lieferant || "", datum: r.datum, monat: (r.datum || x.eingang).slice(0, 7), betrag: r.betrag, mwst: r.mwst, zahlart, karteEnd: r.karteEnd,
    belegnummer: r.rechnungsnr || "", rechnungsnr: r.rechnungsnr || "", rechnungsnrNorm: normNr(r.rechnungsnr), faellig: r.faellig,
    kategorie: merk?.kategorie || r.kategorie, artikel: r.leistung || "", positionen: [], quelle: "digital",
    konto: merk?.konto || r.kontoVorschlag || null, kontoQuelle: merk?.konto ? "lieferant" : r.kontoVorschlag ? "ki" : null, kreditor: merk?.kreditor || null,
    unsicher: [...new Set(unsicher)], hinweis: hinweise.join(" ") || null,
    bildIds: [], originalId: x.fileId, originalExt: x.type === "application/pdf" ? "pdf" : x.type === "image/png" ? "png" : "jpg", dateiname: x.name.slice(0, 80),
    mail: { von: x.absender.slice(0, 120), betreff: x.betreff.slice(0, 120), eingang: x.eingang, ordner: x.ordner },
    datev,
  };
}

export type Lauf = { neu: number; doppelt: number; uebersprungen: number; fehler: number; mails: number; gesendet: number; meldungen: string[] };

// Eine Datei verarbeiten: Duplikat prüfen, speichern, lesen, Beleg anlegen
export async function datei(tenant: string, cfg: any, data: Uint8Array, name: string, m: any, ordner: string, ein: Awaited<ReturnType<typeof einstellungenLesen>>, lauf: Lauf): Promise<"ok" | "nochmal"> {
  const db = dbx(); const typ = art(data); if (!typ || data.length > MAX_DATEI) { lauf.uebersprungen++; return "ok"; }
  const h = sha(data);
  if ((await db.sql`SELECT 1 FROM postfach_datei WHERE tenant_id = ${tenant} AND sha256 = ${h}`).length) { lauf.doppelt++; return "ok"; }
  let r: Rechnung;
  try { r = await rechnungLesen(tenant, data, typ, ein.skr); }
  catch (e: any) { console.error("rechnung lesen", e?.status || "", String(e?.message || "").slice(0, 80)); return "nochmal"; }
  const absender = String(m.from?.emailAddress?.address || "").toLowerCase(), eingang = String(m.receivedDateTime || "");
  if (!SENDEN_ARTEN.has(r.dokumentart)) { await db.sql`INSERT INTO postfach_datei (tenant_id, sha256, art) VALUES (${tenant}, ${h}, ${r.dokumentart}) ON CONFLICT DO NOTHING`; lauf.uebersprungen++; return "ok"; }
  // gleiche Rechnung schon vorhanden (z. B. zweimal geschickt, Mahnung mit Rechnung im Anhang)?
  const nr = normNr(r.rechnungsnr);
  if (nr) {
    const dup = await db.sql`SELECT id, data->>'haendler' AS h, data->'mail'->>'von' AS v FROM docs WHERE tenant_id = ${tenant} AND col = 'belege' AND NOT deleted AND data->>'belegtyp' = 'rechnung' AND data->>'rechnungsnrNorm' = ${nr}`;
    const gleich = dup.find((d: any) => (d.v && d.v.split("@")[1] === absender.split("@")[1]) || (normName(d.h).slice(0, 5) && normName(d.h).slice(0, 5) === normName(r.lieferant).slice(0, 5)));
    if (gleich) { await db.sql`INSERT INTO postfach_datei (tenant_id, sha256, beleg_id, art) VALUES (${tenant}, ${h}, ${gleich.id}, 'doppelt') ON CONFLICT DO NOTHING`; lauf.doppelt++; return "ok"; }
  }
  const fileId = randomBytes(16).toString("hex");
  await ablegen(fileId, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
  await db.sql`INSERT INTO files (id, type, size, parts, complete, created_by, tenant_id, in_eu) VALUES (${fileId}, ${typ}, ${data.byteLength}, 1, TRUE, 'postfach', ${tenant}, TRUE)`;
  const vorSenden = !cfg.senden_ab || new Date(eingang) < new Date(cfg.senden_ab);
  const inDatev = vorSenden ? "Ist schon in DATEV (bisheriger Ablauf vor dem Versand durch die App)." : null;
  const doc = belegDaten(r, { fileId, type: typ, name, absender, betreff: String(m.subject || ""), eingang, ordner, inDatev, ausgeschl: ausgeschlossen(absender, ausschlussListe(cfg.ausschluss)), lief: ein.lief });
  const id = randomBytes(10).toString("hex");
  await db.sql`INSERT INTO docs (tenant_id, col, id, data, updated_by) VALUES (${tenant}, 'belege', ${id}, ${JSON.stringify(doc)}::jsonb, 'postfach')`;
  await db.sql`INSERT INTO postfach_datei (tenant_id, sha256, beleg_id, art) VALUES (${tenant}, ${h}, ${id}, ${r.dokumentart}) ON CONFLICT DO NOTHING`;
  lauf.neu++; return "ok";
}

export async function abrufen(tenant: string, budgetMs: number, lauf: Lauf) {
  const db = dbx(), t0 = Date.now();
  const cfg = (await db.sql`SELECT * FROM postfach WHERE tenant_id = ${tenant}`)[0];
  if (!cfg?.refresh_enc) throw new GraphFehler("Kein Postfach verbunden.");
  const rt = unseal(cfg.refresh_enc); if (!rt) throw new GraphFehler("Die Verbindung zum Postfach ist ungültig. Bitte neu verbinden.", 0, true);
  const tok = await erneuern(rt);
  if (tok.refresh && tok.refresh !== rt) await db.sql`UPDATE postfach SET refresh_enc = ${seal(tok.refresh)} WHERE tenant_id = ${tenant}`;
  const b = basis(cfg.mailbox, cfg.konto), ein = await einstellungenLesen(tenant);
  const stand = { ...(cfg.stand || {}) } as Record<string, string>;
  const fertig = new Set<string>();
  for (const name of String(cfg.ordner || "").split(",").map((s: string) => s.trim()).filter(Boolean).slice(0, 5)) {
    const f = await ordnerFinden(tok.access, b, name);
    if (!f) { lauf.meldungen.push(`Ordner „${name}“ nicht gefunden.`); continue; }
    // 14 Tage Überlappung: Mails, die später in diesen Ordner verschoben wurden, werden auch gefunden
    const ab = new Date(Math.max(new Date(cfg.import_ab + "T00:00:00Z").getTime(), new Date(stand[name] || cfg.import_ab + "T00:00:00Z").getTime() - 14 * 86400_000)).toISOString().replace(/\.\d+Z$/, "Z");
    let ganz = true;
    for await (const m of mails(tok.access, b, f.id, ab)) {
      if (Date.now() - t0 > budgetMs) { ganz = false; break; }
      const key = sha(new TextEncoder().encode(String(m.internetMessageId || m.id))).slice(0, 40);
      if (fertig.has(key)) continue; fertig.add(key);
      const war = (await db.sql`SELECT status, versuche FROM postfach_mail WHERE tenant_id = ${tenant} AND msg_key = ${key}`)[0];
      if (war?.status === "fertig") continue;
      lauf.mails++;
      let nochmal = false;
      try {
        for (const a of await anhaenge(tok.access, b, m.id)) {
          const n = String(a.name || ""), ct = String(a.contentType || "").toLowerCase();
          if (a.size > MAX_DATEI * 1.4) { lauf.uebersprungen++; continue; }
          const pdf = ct.includes("pdf") || /\.pdf$/i.test(n), bild = /^image\/(jpeg|png)$/.test(ct) && !a.isInline && a.size > 40_000, p7m = /pkcs7-mime|\.p7m$/i.test(ct + " " + n);
          if (!pdf && !bild && !p7m) continue;
          const roh = await anhangLaden(tok.access, b, m.id, a.id);
          const dateien = p7m ? pdfsAusSignatur(roh) : [{ name: n, data: roh }];
          if (p7m && !dateien.length) lauf.meldungen.push("Signierte Mail ohne lesbare PDF übersprungen.");
          for (const d of dateien) if ((await datei(tenant, cfg, d.data, d.name, m, f.name, ein, lauf)) === "nochmal") nochmal = true;
        }
      } catch (e: any) { if (e instanceof GraphFehler && e.anmeldung) throw e; console.error("postfach mail", e?.status || "", String(e?.message || "").slice(0, 80)); nochmal = true; }
      const versuche = (war?.versuche || 0) + 1;
      if (nochmal && versuche < 4) { lauf.fehler++; ganz = false;
        await db.sql`INSERT INTO postfach_mail (tenant_id, msg_key, eingang, absender, status, versuche, info) VALUES (${tenant}, ${key}, ${m.receivedDateTime}, ${String(m.from?.emailAddress?.address || "").slice(0, 120)}, 'fehler', ${versuche}, 'wird erneut versucht')
          ON CONFLICT (tenant_id, msg_key) DO UPDATE SET status = 'fehler', versuche = ${versuche}, updated_at = NOW()`; continue; }
      if (nochmal) lauf.meldungen.push(`Eine Mail von ${String(m.from?.emailAddress?.address || "?")} konnte nach 4 Versuchen nicht gelesen werden. Bitte die Rechnung von Hand hochladen.`);
      await db.sql`INSERT INTO postfach_mail (tenant_id, msg_key, eingang, absender, status, versuche, info) VALUES (${tenant}, ${key}, ${m.receivedDateTime}, ${String(m.from?.emailAddress?.address || "").slice(0, 120)}, 'fertig', ${versuche}, ${nochmal ? "nicht lesbar" : null})
        ON CONFLICT (tenant_id, msg_key) DO UPDATE SET status = 'fertig', versuche = ${versuche}, info = EXCLUDED.info, updated_at = NOW()`;
      if (ganz) stand[name] = String(m.receivedDateTime);
    }
    if (ganz && !stand[name]) stand[name] = new Date(t0).toISOString();
  }
  await db.sql`UPDATE postfach SET stand = ${JSON.stringify(stand)}::jsonb WHERE tenant_id = ${tenant}`;
}

const sicher = (t: string) => String(t || "").normalize("NFKD").replace(/[^\w\- ]/g, "").trim().replace(/\s+/g, "-").slice(0, 40);
const dateiname = (d: any) => `${d.datum || "ohne-Datum"}_${sicher(d.haendler) || "Rechnung"}_${sicher(d.rechnungsnr) || "ohne-Nr"}.pdf`;
// Prüfen, ob eine Rechnung jetzt gesendet werden darf (Grund, falls nicht)
export function sendeSperre(d: any, cfg: any): string | null {
  if (d.datev?.status !== "wartet") return "kein Versand vorgesehen";
  if (d.datevNein) return "von Hand auf „nicht an DATEV“ gesetzt";
  if (!SENDEN_ARTEN.has(d.dokumentart || "rechnung")) return "keine Rechnung";
  if (d.geprueft) return null;
  if (cfg.modus === "pruefen") return "wartet auf Prüfung in der App";
  if (!d.rechnungsnr || d.betrag == null || !d.datum) return "Rechnungsnummer, Betrag oder Datum fehlt: bitte prüfen";
  if ((d.unsicher || []).some((k: string) => ["lieferant", "rechnungsnr", "betrag", "datum"].includes(k))) return "unsicher gelesen: bitte prüfen";
  if (d.zahlart === "sonstig" && /bar bezahlt/i.test(d.hinweis || "")) return "bar bezahlt: bitte prüfen";
  return null;
}

export async function rechnungenSenden(tenant: string, budgetMs: number, lauf: Lauf) {
  const db = dbx(), t0 = Date.now();
  const cfg = (await db.sql`SELECT * FROM postfach WHERE tenant_id = ${tenant}`)[0];
  // Versand ist je Weg eigens freigegeben: Postfach über „App sendet ab“, Empfangsadresse über ihren Schalter „an DATEV senden“
  const emp = (await db.sql`SELECT senden FROM empfang WHERE tenant_id = ${tenant}`)[0];
  if (!cfg?.datev_email || (!cfg.senden_ab && !emp?.senden)) return;
  if (!mailReady()) { lauf.meldungen.push("E-Mail-Versand (Brevo) nicht eingerichtet: Rechnungen warten."); return; }
  const sperre = (x: any) => x?.mail?.ordner === EMPFANG_ORDNER ? (emp?.senden ? sendeSperre(x, cfg) : "Versand an DATEV ist für die Empfangsadresse ausgeschaltet")
    : cfg.senden_ab ? sendeSperre(x, cfg) : "Versand an DATEV ist für das Postfach ausgeschaltet";
  const docs = await db.sql`SELECT id, data FROM docs WHERE tenant_id = ${tenant} AND col = 'belege' AND NOT deleted AND data->>'belegtyp' = 'rechnung' AND data->'datev'->>'status' = 'wartet' ORDER BY created_at LIMIT 200`;
  const zuSenden = docs.filter((d: any) => !sperre(d.data));
  for (const d of docs) { const g = sperre(d.data); if (g && g !== d.data?.datev?.info) await patchBeleg(tenant, d.id, { datev: { status: "wartet", info: g } }); }
  for (const d of zuSenden) {
    if (Date.now() - t0 > budgetMs) break;
    const x = d.data;
    // Sperre vor dem Senden: kein zweiter Versand, auch wenn zwei Läufe gleichzeitig starten
    const frei = await db.sql`INSERT INTO datev_gesendet (tenant_id, beleg_id, email, datei) VALUES (${tenant}, ${d.id}, ${cfg.datev_email}, 'wird gesendet') ON CONFLICT DO NOTHING RETURNING beleg_id`;
    if (!frei.length) { await patchBeleg(tenant, d.id, { datev: { status: "gesendet", info: "war schon gesendet" } }); continue; }
    const f = (await db.sql`SELECT type FROM files WHERE id = ${x.originalId} AND tenant_id = ${tenant} AND deleted_at IS NULL`)[0];
    const roh = f ? await holen(x.originalId) : null;
    const bytes = roh ? await alsPdf(new Uint8Array(roh), f.type) : null; // DATEV nimmt nur PDF/TIFF
    const name = dateiname(x);
    if (!bytes) { await db.sql`DELETE FROM datev_gesendet WHERE tenant_id = ${tenant} AND beleg_id = ${d.id} AND email = ${cfg.datev_email}`; await patchBeleg(tenant, d.id, { datev: { status: "wartet", info: "Datei fehlt" } }); continue; }
    try {
      await sendeMail({ to: [cfg.datev_email], subject: `Rechnungseingang: ${x.haendler || "Rechnung"} ${x.rechnungsnr || ""}`.trim(), text: "Rechnung aus der Inhalto Kassenbon-App (Rechnungseingang).", anhang: [{ name, data: new Uint8Array(bytes) }] });
      await db.sql`UPDATE datev_gesendet SET datei = ${name}, gesendet_at = NOW() WHERE tenant_id = ${tenant} AND beleg_id = ${d.id} AND email = ${cfg.datev_email}`;
      const am = new Date().toISOString();
      await patchBeleg(tenant, d.id, { datev: { status: "gesendet", am, an: cfg.datev_email, info: "an DATEV gesendet" } });
      await versandLog(tenant, { beleg_id: d.id, art: "rechnung", an: cfg.datev_email, datei: name, ok: true, info: "gesendet", belegdatum: x.datum, name: x.haendler, betrag: x.betrag });
      await protokoll(tenant, null, "datev", cfg.datev_email, true, "1 Rechnung");
      lauf.gesendet++;
    } catch (e: any) {
      await db.sql`DELETE FROM datev_gesendet WHERE tenant_id = ${tenant} AND beleg_id = ${d.id} AND email = ${cfg.datev_email}`;
      const msg = String(e?.message || "Senden fehlgeschlagen").slice(0, 200);
      await patchBeleg(tenant, d.id, { datev: { status: "wartet", info: "Senden fehlgeschlagen, neuer Versuch beim nächsten Lauf: " + msg } });
      await versandLog(tenant, { beleg_id: d.id, art: "rechnung", an: cfg.datev_email, datei: name, ok: false, info: msg, belegdatum: x.datum, name: x.haendler, betrag: x.betrag });
      lauf.meldungen.push("Senden an DATEV fehlgeschlagen: " + msg); break;
    }
  }
}

// Ein Lauf für eine Firma: holen, dann senden. Nur ein Lauf je Firma gleichzeitig.
export async function laufFirma(tenant: string, budgetMs = 11 * 60_000) {
  const db = dbx();
  const ich = await db.sql`UPDATE postfach SET laeuft_seit = NOW() WHERE tenant_id = ${tenant} AND (laeuft_seit IS NULL OR laeuft_seit < NOW() - INTERVAL '15 minutes') RETURNING tenant_id`;
  if (!ich.length) return "läuft schon";
  const lauf: Lauf = { neu: 0, doppelt: 0, uebersprungen: 0, fehler: 0, mails: 0, gesendet: 0, meldungen: [] };
  let fehler: string | null = null;
  try {
    if (graphReady()) await abrufen(tenant, budgetMs * 0.8, lauf); else fehler = "Microsoft-Zugang der App ist noch nicht eingerichtet.";
  } catch (e: any) { fehler = e instanceof GraphFehler ? e.message : "Abruf fehlgeschlagen."; if (!(e instanceof GraphFehler)) console.error("postfach", String(e?.message || "").slice(0, 120)); }
  try { await rechnungenSenden(tenant, budgetMs * 0.2, lauf); } catch (e: any) { console.error("rechnung senden", String(e?.message || "").slice(0, 120)); lauf.meldungen.push("Senden unterbrochen."); }
  const status = `${lauf.mails} Mails geprüft, ${lauf.neu} neue Rechnungen, ${lauf.doppelt} doppelt, ${lauf.uebersprungen} keine Rechnung, ${lauf.gesendet} an DATEV gesendet${lauf.fehler ? `, ${lauf.fehler} folgen später` : ""}${lauf.meldungen.length ? ". " + [...new Set(lauf.meldungen)].slice(0, 3).join(" ") : ""}`;
  await db.sql`UPDATE postfach SET laeuft_seit = NULL, zuletzt = NOW(), letzter_status = ${status.slice(0, 500)}, fehler = ${fehler} WHERE tenant_id = ${tenant}`;
  return fehler || status;
}

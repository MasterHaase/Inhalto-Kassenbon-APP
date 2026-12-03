// Eine importierte Rechnung neu auslesen (Knopf „Neu auslesen“ in der App). Versandstatus bleibt erhalten.
import { dbx } from "./db.mts";
import { holen } from "./speicher.mts";
import { rechnungLesen } from "./ki.mts";
import { normNr } from "./rechnungen.mts";

export async function neuLesen(tenant: string, id: string) {
  const db = dbx();
  const d = (await db.sql`SELECT data FROM docs WHERE tenant_id = ${tenant} AND col = 'belege' AND id = ${id} AND NOT deleted`)[0]?.data;
  if (!d || d.belegtyp !== "rechnung" || !d.originalId) return;
  const f = (await db.sql`SELECT type FROM files WHERE id = ${d.originalId} AND tenant_id = ${tenant} AND deleted_at IS NULL`)[0];
  const b = f ? await holen(d.originalId) : null;
  const patch = async (x: object) => db.sql`UPDATE docs SET data = data || ${JSON.stringify(x)}::jsonb, version = version + 1, seq = nextval('doc_seq'), updated_at = NOW(), updated_by = 'postfach'
    WHERE tenant_id = ${tenant} AND col = 'belege' AND id = ${id} AND NOT deleted`;
  if (!b) { await patch({ status: "fehler", hinweis: "Die Datei der Rechnung fehlt." }); return; }
  const skr = (await db.sql`SELECT data->>'skr' AS s FROM docs WHERE tenant_id = ${tenant} AND col = 'einstellungen' AND id = 'datev'`)[0]?.s === "SKR04" ? "SKR04" : "SKR03";
  try {
    const r = await rechnungLesen(tenant, new Uint8Array(b), f.type, skr);
    await patch({ status: "fertig", geprueft: false, dokumentart: r.dokumentart, haendler: d.kontoQuelle === "lieferant" ? d.haendler : (r.lieferant || d.haendler), datum: r.datum, monat: (r.datum || d.monat || "").slice(0, 7) || d.monat,
      betrag: r.betrag, mwst: r.mwst, belegnummer: r.rechnungsnr || "", rechnungsnr: r.rechnungsnr || "", rechnungsnrNorm: normNr(r.rechnungsnr), faellig: r.faellig,
      artikel: r.leistung || "", unsicher: r.unsicher, hinweis: r.hinweis, ...(d.kontoQuelle === "lieferant" ? {} : { kategorie: r.kategorie, konto: r.kontoVorschlag, kontoQuelle: r.kontoVorschlag ? "ki" : null }) });
  } catch { await patch({ status: "fehler", hinweis: "Neu auslesen fehlgeschlagen. Bitte Werte selbst eintragen." }); }
}

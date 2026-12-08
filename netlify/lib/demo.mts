// Demo-Zugang für Vorführungen: eigene Firma mit Beispielbelegen (erfundene Händler), läuft nach ein paar Tagen ab.
// In einer Demo-Firma ist jeder Versand nach außen gesperrt (E-Mail, DATEV, Kassenbuch-Schnittstelle, Postfach),
// das Auslesen ist auf 30 Belege im Monat begrenzt. Die Bilder liegen als Data-URL in der Sammlung "bilder"
// (wie der Ersatzweg der App), damit keine Dateien im Speicher angelegt werden müssen.
import jpeg from "jpeg-js";
import DEMO from "./demo-belege.json" with { type: "json" };
import { dbx } from "./db.mts";
import { hashPassword, newPassword, newId } from "./auth.mts";

type Glyph = { w: number; h: number; m: string };
type Bon = { tage: number; uhrzeit: string; haendler: string; betrag: number; zahlart: string; kategorie: string; belegnummer: string; geprueft: boolean;
  artikel: string; positionen: any[]; mwst: any[]; bild: string; thumb: string; datumXY: [number, number] };
const daten = () => DEMO as unknown as { glyphen: Record<string, Glyph>; belege: Bon[] };

// Datum (TT.MM.JJJJ) an die freigelassene Stelle des Bons schreiben
export function bildMitDatum(b: Bon, datumDe: string): string {
  const roh = jpeg.decode(Buffer.from(b.bild, "base64"), { useTArray: true, formatAsRGBA: true });
  let x = b.datumXY[0]; const y0 = b.datumXY[1];
  for (const ch of datumDe) {
    const g = daten().glyphen[ch]; if (!g) { x += 8; continue; }
    const m = Buffer.from(g.m, "base64");
    for (let yy = 0; yy < g.h; yy++) for (let xx = 0; xx < g.w; xx++) {
      const a = m[yy * g.w + xx] / 255; if (!a) continue;
      const px = x + xx, py = y0 + yy; if (px < 0 || py < 0 || px >= roh.width || py >= roh.height) continue;
      const i = (py * roh.width + px) * 4;
      for (let k = 0; k < 3; k++) roh.data[i + k] = Math.round(roh.data[i + k] * (1 - a) + 30 * a);
    }
    x += g.w;
  }
  const out = jpeg.encode({ data: roh.data, width: roh.width, height: roh.height }, 80);
  return "data:image/jpeg;base64," + Buffer.from(out.data).toString("base64");
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const de = (s: string) => `${s.slice(8, 10)}.${s.slice(5, 7)}.${s.slice(0, 4)}`;

// Beispieldaten in eine (leere) Firma schreiben
export async function demoDatenAnlegen(tenant: string) {
  const db = dbx(), jetzt = Date.now();
  for (const b of daten().belege) {
    const datum = iso(new Date(jetzt - b.tage * 86400e3));
    const bildId = newId(10);
    await db.sql`INSERT INTO docs (tenant_id, col, id, data, updated_by) VALUES (${tenant}, 'bilder', ${bildId}, ${JSON.stringify({ data: bildMitDatum(b, de(datum)), erstellt: jetzt })}::jsonb, 'demo')`;
    const beleg = { erstellt: jetzt - b.tage * 86400e3, monat: datum.slice(0, 7), datum, uhrzeit: b.uhrzeit, betrag: b.betrag, zahlart: b.zahlart, haendler: b.haendler,
      kategorie: b.kategorie, karte_endziffern: b.zahlart === "ec" ? "1234" : b.zahlart === "kreditkarte" ? "4242" : null, artikel: b.artikel, positionen: b.positionen, belegnummer: b.belegnummer, mwst: b.mwst, quelle: "foto", unsicher: b.geprueft ? [] : ["kategorie"],
      hinweis: b.geprueft ? null : "Beispiel: Bitte prüfen und mit „Stimmt, speichern“ bestätigen.", bildIds: ["db:" + bildId], thumbData: b.thumb, originalId: null, originalExt: null,
      dateiname: "Beispielbon.jpg", geprueft: b.geprueft, status: "fertig", demo: true };
    await db.sql`INSERT INTO docs (tenant_id, col, id, data, updated_by) VALUES (${tenant}, 'belege', ${newId(10)}, ${JSON.stringify(beleg)}::jsonb, 'demo')`;
  }
  const datev = { skr: "SKR04", berater: "1234567", mandant: "10001", wjMonat: "01", kontenlaenge: "6", stapel: "aus", nachtrag: "aus" };
  await db.sql`INSERT INTO docs (tenant_id, col, id, data, updated_by) VALUES (${tenant}, 'einstellungen', 'datev', ${JSON.stringify(datev)}::jsonb, 'demo')
    ON CONFLICT (tenant_id, col, id) DO NOTHING`;
  for (const k of [{ endziffern: "4242", art: "kreditkarte", name: "Firmen-Kreditkarte (Beispiel)" }, { endziffern: "1234", art: "ec", name: "Geschäftskonto EC (Beispiel)" }])
    await db.sql`INSERT INTO docs (tenant_id, col, id, data, updated_by) VALUES (${tenant}, 'karten', ${newId(10)}, ${JSON.stringify({ ...k, bereich: "geschaeft", erstellt: jetzt })}::jsonb, 'demo')`;
}

// Neue Demo-Firma mit Login anlegen (nur Betreiber)
export async function demoAnlegen(tage = 14, name?: string) {
  const db = dbx();
  const tid = "demo" + newId(4), email = `demo-${newId(3)}@demo.inhalto.de`, pw = newPassword();
  const ablauf = new Date(Date.now() + Math.min(60, Math.max(1, tage)) * 86400e3);
  await db.sql`INSERT INTO tenants (id, name, demo, ablauf, notiz) VALUES (${tid}, ${String(name || "").trim().slice(0, 120) || "Demo-Firma"}, TRUE, ${ablauf.toISOString()}, 'Demo-Zugang')`;
  await db.sql`INSERT INTO users (id, tenant_id, email, name, pw_hash, role) VALUES (${newId()}, ${tid}, ${email}, 'Demo', ${hashPassword(pw)}, 'inhaber')`;
  await demoDatenAnlegen(tid);
  return { id: tid, email, passwort: pw, ablauf: ablauf.toISOString() };
}

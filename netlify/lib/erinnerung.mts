// Inhalt der Erinnerung: was ist zu prüfen, was muss ins Kassenbuch (Bar), was ist neu
import { dbx } from "./db.mts";
import { esc } from "./mail.mts";

const eur = (n: number) => (Math.round(n * 100) / 100).toLocaleString("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " €";
const dat = (d: string) => (/^\d{4}-\d{2}-\d{2}/.test(d || "") ? `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}` : "ohne Datum");

export function berlinJetzt(d = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("de-DE", { timeZone: "Europe/Berlin", weekday: "short", hour: "2-digit", hourCycle: "h23" }).formatToParts(d).map(x => [x.type, x.value]));
  const tage: Record<string, number> = { Mo: 1, Di: 2, Mi: 3, Do: 4, Fr: 5, Sa: 6, So: 7 };
  return { stunde: Number(p.hour), wochentag: tage[String(p.weekday).replace(".", "")] || 0 };
}

export async function zusammenfassung(tenant: string, seit: Date, origin: string) {
  const db = dbx();
  const rows = await db.sql`SELECT data, created_at FROM docs WHERE tenant_id = ${tenant} AND col = 'belege' AND NOT deleted`;
  const privat = (d: any) => d.bereichManuell && d.bereich === "privat";
  const zuPruefen = rows.filter((r: any) => { const d = r.data || {}; return !d.geprueft && (d.status !== "fertig" || (d.unsicher || []).length > 0 || d.betrag == null || !d.datum || d.zahlart === "unbekannt"); }).length;
  const neu = rows.filter((r: any) => new Date(r.created_at) > seit);
  const bar = neu.filter((r: any) => (r.data?.zahlart === "bar" || r.data?.zahlart === "privatkarte") && !privat(r.data) && !r.data?.kbExportiert && !r.data?.exportiert).map((r: any) => r.data)
    .sort((a: any, b: any) => String(a.datum || "").localeCompare(String(b.datum || "")));
  const karte = neu.filter((r: any) => (r.data?.zahlart === "ec" || r.data?.zahlart === "kreditkarte") && !r.data?.exportiert).length;
  const offenExport = rows.filter((r: any) => !r.data?.exportiert && !privat(r.data) && r.data?.monat && r.data.monat < new Date().toISOString().slice(0, 7)).length;
  const leer = !zuPruefen && !neu.length && !offenExport;

  const zeilen: string[] = [];
  if (zuPruefen) zeilen.push(`${zuPruefen} Beleg${zuPruefen === 1 ? "" : "e"} zu prüfen`);
  if (bar.length) zeilen.push(`${bar.length} Bar-Beleg${bar.length === 1 ? "" : "e"} ins Kassenbuch (Summe ${eur(bar.reduce((s: number, d: any) => s + (Number(d.betrag) || 0), 0))})`);
  if (karte) zeilen.push(`${karte} neue Karten-/EC-Beleg${karte === 1 ? "" : "e"}`);
  if (offenExport) zeilen.push(`${offenExport} Beleg${offenExport === 1 ? "" : "e"} aus Vormonaten noch nicht exportiert`);
  const kurz = zeilen.join(" · ") || "Alles erledigt.";

  const barText = bar.slice(0, 60).map((d: any) => `${dat(d.datum)}  ${String(d.haendler || "?").slice(0, 40)}  ${eur(Number(d.betrag) || 0)}${d.privatkauf ? "  (Privatentnahme)" : ""}`);
  const link = origin + "/";
  const text = `Hallo,\n\nhier deine Übersicht aus der Kassenbon-App:\n\n${zeilen.map(z => "• " + z).join("\n") || "Alles erledigt."}\n` +
    (barText.length ? `\nIns Kassenbuch (Bar):\n${barText.join("\n")}${bar.length > 60 ? `\n… und ${bar.length - 60} weitere` : ""}\n` : "") +
    `\nZur App: ${link}\n\nDiese Erinnerung kannst du in der App unter Einstellungen → Erinnerungen ändern oder abschalten.`;
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222">
<p>Hallo,</p><p>hier deine Übersicht aus der Kassenbon-App:</p>
<ul>${zeilen.map(z => `<li>${esc(z)}</li>`).join("") || "<li>Alles erledigt.</li>"}</ul>
${bar.length ? `<p><b>Ins Kassenbuch (Bar):</b></p><table style="border-collapse:collapse;font-size:13px">${bar.slice(0, 60).map((d: any) => `<tr><td style="padding:2px 10px 2px 0">${dat(d.datum)}</td><td style="padding:2px 10px 2px 0">${esc(String(d.haendler || "?").slice(0, 40))}</td><td style="padding:2px 0;text-align:right">${eur(Number(d.betrag) || 0)}</td><td style="padding:2px 0 2px 8px;color:#666">${d.privatkauf ? "Privatentnahme" : ""}</td></tr>`).join("")}</table>` : ""}
<p><a href="${link}" style="display:inline-block;background:#2e7d32;color:#fff;padding:9px 16px;border-radius:6px;text-decoration:none">Kassenbon-App öffnen</a></p>
<p style="color:#777;font-size:12px">Diese Erinnerung kannst du in der App unter Einstellungen → Erinnerungen ändern oder abschalten.</p></div>`;
  return { leer, kurz, text, html, zahlen: { zuPruefen, neu: neu.length, bar: bar.length, karte, offenExport } };
}

// Hintergrundfunktion (bis 15 Minuten): Rechnungen aus dem Postfach holen, auslesen, an DATEV senden.
// Aufruf nur mit gültigem Nachweis (HMAC, 10 Minuten gültig). Body: {tenant?, beleg?}
import type { Context } from "@netlify/functions";
import { dbx } from "../lib/db.mts";
import { laufFirma } from "../lib/rechnungen.mts";
import { neuLesen } from "../lib/rechnung-neu.mts";
import { rLaufOk } from "../lib/rlauf.mts";
import { empfangLauf } from "../lib/empfang.mts";

export default async (req: Request, _context: Context) => {
  const ts = Number(req.headers.get("x-ts")), t = req.headers.get("x-lauf") || "";
  let b: any = {}; try { b = JSON.parse(await req.text()); } catch {}
  const tenant = typeof b.tenant === "string" ? b.tenant.slice(0, 80) : "";
  if (req.method !== "POST" || !rLaufOk(ts, tenant, t)) return new Response("Nicht erlaubt", { status: 403 });
  try {
    if (tenant && typeof b.beleg === "string") { await neuLesen(tenant, b.beleg.slice(0, 80)); return new Response(null, { status: 202 }); }
    // Empfangsadresse: neue Mail eingegangen (Webhook) oder „Jetzt verarbeiten“
    if (tenant && b.empfang === true) { console.log("Empfang", tenant, String(await empfangLauf(tenant, 11 * 60_000)).split(". ")[0]); return new Response(null, { status: 202 }); }
    const firmen = tenant ? [tenant] : (await dbx().sql`SELECT p.tenant_id FROM postfach p JOIN tenants t ON t.id = p.tenant_id WHERE p.refresh_enc IS NOT NULL AND COALESCE(t.status, '') <> 'gesperrt'`).map((r: any) => r.tenant_id);
    const t0 = Date.now();
    for (const f of firmen) {
      const rest = 13 * 60_000 - (Date.now() - t0); if (rest < 60_000) break;
      console.log("Rechnungen", f, String(await laufFirma(f, Math.min(rest, tenant ? 11 * 60_000 : 6 * 60_000))).split(". ")[0]); // nur Zahlen, keine Absender
    }
    // stündlich: liegengebliebene Mails an die Empfangsadresse (z. B. KI kurz nicht erreichbar) und wartende Rechnungen
    if (!tenant) {
      const emp = (await dbx().sql`SELECT DISTINCT e.tenant_id FROM empfang e JOIN tenants t ON t.id = e.tenant_id
        WHERE COALESCE(t.status, '') <> 'gesperrt' AND (e.senden OR EXISTS (SELECT 1 FROM empfang_mail m WHERE m.tenant_id = e.tenant_id AND m.status IN ('neu', 'fehler') AND m.versuche < 4))`).map((r: any) => r.tenant_id);
      for (const f of emp) {
        const rest = 13 * 60_000 - (Date.now() - t0); if (rest < 60_000) break;
        console.log("Empfang", f, String(await empfangLauf(f, Math.min(rest, 4 * 60_000))).split(". ")[0]);
      }
    }
  } catch (e: any) { console.error("Rechnungen-Lauf", String(e?.message || "").slice(0, 120)); }
  return new Response(null, { status: 202 });
};

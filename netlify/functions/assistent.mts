// Sprachassistent: versteht einen gesprochenen/getippten Wunsch und gibt einen Auftrag zurück,
// den die App selbst ausführt (Exporte erstellen, in „Meine Dateien“ ablegen, auf Wunsch nach Rückfrage mailen).
// Claude wählt nur aus einer festen Liste von Aufgaben; ändern, löschen oder senden kann es nicht selbst.
import type { Config, Context } from "@netlify/functions";
import Anthropic from "@anthropic-ai/sdk";
import AnthropicBedrock from "@anthropic-ai/bedrock-sdk";
import { readSession, json, unauthorized, sameOrigin, gesperrt } from "../lib/auth.mts";
import { dbx } from "../lib/db.mts";
import { adressen } from "../lib/mail.mts";

export const ARTEN: Record<string, string> = {
  kontextf: "Kontiertes Kassenbuch (nur Bar) als DATEV-Importdatei (EXTF-Buchungsstapel) für den Steuerberater",
  kontpdf: "Kontierung Kassenbuch als PDF (nur Bar, Konto je Beleg, Summen je Konto)",
  kontxlsx: "Kontierung Kassenbuch als Excel",
  kbpdf: "Kassenbuch-Liste als PDF (zum Eintragen in die Hotelsoftware)",
  kbxlsx: "Kassenbuch-Liste als Excel",
  kbcsv: "Kassenbuch-Liste als CSV",
  bankpdf: "Liste Bank- und Kartenbelege (EC, Kreditkarte, Überweisung) als PDF",
  bankcsv: "Liste Bank- und Kartenbelege als CSV",
  positionen: "Einzelartikel aus dem Kassenbuch als Excel (jeder Artikel eine Zeile)",
  bilderpdf: "Alle Bonbilder eines Monats als PDF (ein Bon pro Seite)",
  zip: "Alle Belege einzeln als ZIP, in Ordnern Kasse / Bank / Kreditkarte",
  paket: "Monatspaket als ZIP (Kassenbuch, Kontierung, Listen und Belegbilder komplett)",
};
const MONAT = /^\d{4}-\d{2}$/;

const PROMPT = (k: any) => `Du bist der Assistent in der „Inhalto Kassenbon-App“ eines Hotels. Der Nutzer sagt oder tippt auf Deutsch, was er braucht.
Du antwortest immer mit dem Werkzeug "auftrag". Die App führt die Aufgaben danach selbst aus und legt die Dateien unter „Meine Dateien“ ab.

Heute ist ${k.heute}. Angezeigter Monat in der App: ${k.aktuell || "unbekannt"}.
Monate mit Belegen (Monat: Bar-Belege, Karten-/Bankbelege, noch zu prüfen):
${(k.monate || []).map((m: any) => `- ${m.monat}: ${m.bar} bar (${m.barSumme} €), ${m.karte} Karte/Bank (${m.karteSumme} €), ${m.pruefen} zu prüfen`).join("\n") || "- keine"}
Steuerberater-Adresse in der App hinterlegt: ${k.stb ? "ja" : "nein"}.

Mögliche Aufgaben (art):
${Object.entries(ARTEN).map(([a, t]) => `- ${a}: ${t}`).join("\n")}

Regeln:
- Je Monat und Dateiart eine Aufgabe. "September und Oktober" = zwei Aufgaben. "alle Monate" = jeder Monat aus der Liste mit Belegen. Ohne Monatsangabe: angezeigter Monat. "letzter Monat" = Vormonat von heute.
- "für den Steuerberater", "DATEV", "zum Einlesen", "Buchungsstapel" beim Kassenbuch = kontextf. "Kassenbuch zum Eintragen/Abtippen" = kbpdf. "alles für den Monat" = paket.
- Format: PDF, wenn nichts gesagt wird; Excel/CSV nur, wenn gewünscht (bei kontextf immer CSV, das ist das DATEV-Format).
- an: nur ausfüllen, wenn der Nutzer ausdrücklich senden/schicken/mailen möchte. "steuerberater", wenn er an den Steuerberater senden will, sonst genau die genannte E-Mail-Adresse. Niemals eine Adresse erfinden.
- Fragen zu Zahlen (wie viele Belege, Summen, was ist zu prüfen) beantwortest du aus der Liste oben in "antwort" ohne Aufgaben.
- Wenn der Wunsch mit den Aufgaben nicht geht (z. B. Belege ändern oder löschen, neue Auswertungen), sag das freundlich in "antwort" und nenne, was geht. Keine Aufgaben erfinden.
- "antwort": kurz, freundlich, auf Deutsch, in Du-Form, ein bis zwei Sätze, was du jetzt machst.`;

const TOOL = {
  name: "auftrag",
  description: "Auftrag an die App: kurze Antwort an den Nutzer, Liste der zu erstellenden Dateien, optional Empfänger.",
  input_schema: {
    type: "object" as const,
    properties: {
      antwort: { type: "string", description: "Kurze Antwort an den Nutzer auf Deutsch." },
      aufgaben: { type: "array", items: { type: "object", properties: { art: { type: "string", enum: Object.keys(ARTEN) }, monat: { type: "string", description: "YYYY-MM" } }, required: ["art", "monat"] } },
      an: { type: ["string", "null"], description: "\"steuerberater\", eine vom Nutzer genannte E-Mail-Adresse, oder null." },
    },
    required: ["antwort", "aufgaben", "an"],
  },
};

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const who = await readSession(context, req);
  if (!who) return unauthorized();
  if (who.gesperrt) return gesperrt();
  if (req.method !== "POST") return json({ error: "Methode nicht erlaubt." }, 405);
  const bk = Netlify.env.get("BEDROCK_ACCESS_KEY_ID"), bs = Netlify.env.get("BEDROCK_SECRET_ACCESS_KEY"), apiKey = Netlify.env.get("ANTHROPIC_API_KEY");
  if (!(bk && bs) && !apiKey) return json({ error: "Der Anthropic-API-Schlüssel ist noch nicht eingetragen." }, 503);
  let b: any = {}; try { b = await req.json(); } catch {}
  const text = String(b.text || "").replace(/[\u0000-\u001f]+/g, " ").trim().slice(0, 1000);
  if (!text) return json({ error: "Bitte sag oder tippe, was du brauchst." }, 400);
  const k = b.kontext || {};
  const kontext = { heute: /^\d{4}-\d{2}-\d{2}$/.test(k.heute) ? k.heute : new Date().toISOString().slice(0, 10), aktuell: MONAT.test(k.aktuell) ? k.aktuell : null, stb: !!k.stb,
    monate: (Array.isArray(k.monate) ? k.monate : []).filter((m: any) => MONAT.test(m?.monat)).slice(-36).map((m: any) => ({ monat: m.monat, bar: +m.bar || 0, karte: +m.karte || 0, pruefen: +m.pruefen || 0, barSumme: (+m.barSumme || 0).toFixed(2), karteSumme: (+m.karteSumme || 0).toFixed(2) })) };
  const params: any = { max_tokens: 2000, system: PROMPT(kontext), tools: [TOOL], tool_choice: { type: "tool", name: "auftrag" }, messages: [{ role: "user", content: text }] };
  try {
    let msg: any;
    if (bk && bs) {
      const client = new AnthropicBedrock({ awsRegion: Netlify.env.get("BEDROCK_REGION") || "eu-central-1", awsAccessKey: bk, awsSecretKey: bs, maxRetries: 1, timeout: 40_000 });
      msg = await client.messages.create({ model: Netlify.env.get("BEDROCK_MODEL") || "eu.anthropic.claude-sonnet-5-5", ...params });
    } else {
      const client = new Anthropic({ apiKey, maxRetries: 1, timeout: 40_000 });
      msg = await client.messages.create({ model: Netlify.env.get("ASSISTENT_MODEL") || Netlify.env.get("AI_MODEL") || "claude-opus-5-5", ...params });
    }
    try {
      const monat = new Date().toISOString().slice(0, 7), u: any = msg.usage || {};
      await dbx().sql`INSERT INTO usage (tenant_id, monat, ai_calls, input_tokens, output_tokens) VALUES (${who.tenant}, ${monat}, 1, ${(u.input_tokens || 0) + (u.cache_read_input_tokens || 0)}, ${u.output_tokens || 0})
        ON CONFLICT (tenant_id, monat) DO UPDATE SET ai_calls = usage.ai_calls + 1, input_tokens = usage.input_tokens + EXCLUDED.input_tokens, output_tokens = usage.output_tokens + EXCLUDED.output_tokens`;
    } catch {}
    const tu = (msg.content || []).find((c: any) => c.type === "tool_use" && c.name === "auftrag");
    if (!tu) return json({ error: "Das habe ich nicht verstanden. Bitte nochmal anders sagen." }, 422);
    const inp: any = tu.input || {};
    // Antwort streng prüfen: nur bekannte Aufgaben, gültige Monate, Empfänger nur "steuerberater" oder eine Adresse, die im gesagten Text vorkommt
    const gesehen = new Set<string>();
    const aufgaben = (Array.isArray(inp.aufgaben) ? inp.aufgaben : []).filter((a: any) => ARTEN[a?.art] && MONAT.test(String(a?.monat || "")))
      .map((a: any) => ({ art: a.art, monat: a.monat })).filter((a: any) => { const s = a.art + a.monat; if (gesehen.has(s)) return false; gesehen.add(s); return true; }).slice(0, 24);
    let an: string | null = null;
    if (typeof inp.an === "string") { const x = inp.an.trim().toLowerCase(); if (x === "steuerberater") an = "steuerberater"; else { const a = adressen(x)[0]; if (a && text.toLowerCase().replace(/\s+(at|ät)\s+/g, "@").replace(/\s+punkt\s+/g, ".").includes(a.split("@")[0])) an = a; } }
    return json({ antwort: String(inp.antwort || "").slice(0, 600), aufgaben, an });
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return json({ error: "Der Anthropic-API-Schlüssel ist ungültig." }, 503);
    if (e instanceof Anthropic.RateLimitError) return json({ error: "Gerade zu viele Anfragen. Bitte gleich nochmal versuchen." }, 429);
    console.error("assistent", e);
    return json({ error: "Der Assistent ist gerade nicht erreichbar. Bitte gleich nochmal versuchen." }, 502);
  }
};

export const config: Config = { path: "/api/assistent" };

// Bon auslesen mit Claude: Prompt + bis zu 6 Bilder rein, JSON raus
import type { Config, Context } from "@netlify/functions";
import Anthropic from "@anthropic-ai/sdk";
import AnthropicBedrock from "@anthropic-ai/bedrock-sdk";
import { readSession, json, unauthorized, sameOrigin, gesperrt } from "../lib/auth.mts";
import { dbx } from "../lib/db.mts";

const MAX_IMAGES = 6;
const IMG_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

function extractJson(text: string): unknown {
  const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  try { return JSON.parse(t); } catch {}
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a >= 0 && b > a) return JSON.parse(t.slice(a, b + 1));
  throw new Error("Antwort enthielt kein JSON");
}

export default async (req: Request, context: Context) => {
  if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
  const who = await readSession(context, req);
  if (!who) return unauthorized();
  if (who.gesperrt) return gesperrt();
  if (req.method === "GET") return json({ images: { maxCount: MAX_IMAGES } });
  if (req.method !== "POST") return json({ error: "Methode nicht erlaubt." }, 405);
  // Demo: höchstens 30 Auslesungen im Monat (Kosten begrenzen)
  if (who.demo) {
    const n = Number((await dbx().sql`SELECT ai_calls FROM usage WHERE tenant_id = ${who.tenant} AND monat = ${new Date().toISOString().slice(0, 7)}`)[0]?.ai_calls || 0);
    if (n >= 30) return json({ error: "In der Demo sind höchstens 30 Belege zum Auslesen möglich. Für mehr bitte einen eigenen Zugang anlegen." }, 429);
  }
  // EU-Betrieb: Sind Bedrock-Zugangsdaten hinterlegt, läuft das Auslesen über Amazon Bedrock mit EU-Profil
  // (Anfrage aus Frankfurt, Verarbeitung nur in EU-Rechenzentren). Sonst über die Anthropic-API.
  const bk = Netlify.env.get("BEDROCK_ACCESS_KEY_ID"), bs = Netlify.env.get("BEDROCK_SECRET_ACCESS_KEY");
  const apiKey = Netlify.env.get("ANTHROPIC_API_KEY");
  if (!(bk && bs) && !apiKey) return json({ error: "Der Anthropic-API-Schlüssel ist noch nicht eingetragen." }, 503);

  const form = await req.formData();
  const prompt = String(form.get("prompt") || "").slice(0, 30_000);
  const files = form.getAll("image").filter((f): f is File => f instanceof File).slice(0, MAX_IMAGES);
  if (!prompt || !files.length) return json({ error: "Prompt oder Bilder fehlen." }, 400);

  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  for (const f of files) {
    const type = IMG_TYPES.has(f.type) ? f.type : "image/jpeg";
    content.push({ type: "image", source: { type: "base64", media_type: type as "image/jpeg", data: Buffer.from(await f.arrayBuffer()).toString("base64") } });
  }
  content.push({ type: "text", text: prompt + "\n\nAntworte ausschließlich mit dem JSON-Objekt, ohne weiteren Text." });

  try {
    let msg: any;
    if (bk && bs) {
      const client = new AnthropicBedrock({ awsRegion: Netlify.env.get("BEDROCK_REGION") || "eu-central-1", awsAccessKey: bk, awsSecretKey: bs, maxRetries: 1, timeout: 55_000 });
      msg = await client.messages.stream({
        model: Netlify.env.get("BEDROCK_MODEL") || "eu.anthropic.claude-sonnet-5-5",
        max_tokens: 16000,
        messages: [{ role: "user", content: content as any }],
      }).finalMessage();
    } else {
      const client = new Anthropic({ apiKey, maxRetries: 1, timeout: 55_000 });
      msg = await client.beta.messages.stream({
        model: Netlify.env.get("AI_MODEL") || "claude-opus-5-5",
        max_tokens: 16000,
        output_config: { effort: (Netlify.env.get("AI_EFFORT") as "low" | "medium" | "high") || "low" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        messages: [{ role: "user", content }],
      } as any).finalMessage();
    }
    // Verbrauch je Firma und Monat mitzählen (für die Kostenübersicht)
    try {
      const monat = new Date().toISOString().slice(0, 7), u: any = msg.usage || {};
      const inp = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
      await dbx().sql`INSERT INTO usage (tenant_id, monat, ai_calls, input_tokens, output_tokens) VALUES (${who.tenant}, ${monat}, 1, ${inp}, ${u.output_tokens || 0})
        ON CONFLICT (tenant_id, monat) DO UPDATE SET ai_calls = usage.ai_calls + 1, input_tokens = usage.input_tokens + EXCLUDED.input_tokens, output_tokens = usage.output_tokens + EXCLUDED.output_tokens`;
    } catch {}
    if (msg.stop_reason === "refusal") return json({ error: "Das Bild konnte nicht ausgelesen werden." }, 422);
    const text = msg.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    return json(extractJson(text));
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return json({ error: "Der Anthropic-API-Schlüssel ist ungültig." }, 503);
    if (e instanceof Anthropic.RateLimitError) return json({ error: "Gerade zu viele Anfragen. Bitte gleich nochmal versuchen." }, 429);
    if (e instanceof Anthropic.APIError) return json({ error: `Auslesen fehlgeschlagen (${e.status}).` }, 502);
    return json({ error: "Auslesen fehlgeschlagen." }, 502);
  }
};

export const config: Config = { path: "/api/ai" };

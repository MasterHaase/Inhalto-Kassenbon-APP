// Online-Kauf mit Stripe
// POST /api/kauf/checkout   {firma, name, email}  → {url} zur Stripe-Bezahlseite (öffentlich)
// GET  /api/kauf/status?session_id=…              → nach der Zahlung: Zugang + Startpasswort (einmalig), meldet direkt an
// POST /api/kauf/portal                           → Stripe-Kundenportal (Rechnungen, Zahlungsart, Kündigung), nur Inhaber
// POST /api/kauf/webhook                          → Ereignisse von Stripe (Signatur geprüft)
// GET  /api/kauf/info                             → ob der Kauf eingerichtet ist (für die Startseite)
import type { Config, Context } from "@netlify/functions";
import { dbx } from "../lib/db.mts";
import { json, readSession, setSessionCookie, sameOrigin, forbidden, unauthorized, hashPassword, newPassword, newId, normEmail, validEmail } from "../lib/auth.mts";
import { stripe, stripeReady, verifyWebhook, seal, unseal, periodEnd } from "../lib/stripe.mts";

const origin = (req: Request) => new URL(req.url).origin;

export default async (req: Request, context: Context) => {
  const aktion = context.params.aktion;
  const db = dbx();

  if (aktion === "info" && req.method === "GET") return json({ bereit: stripeReady() });

  /* ---------- Bezahlseite öffnen ---------- */
  if (aktion === "checkout" && req.method === "POST") {
    if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
    if (!stripeReady()) return json({ error: "Der Online-Kauf ist noch nicht eingerichtet. Bitte melde dich direkt beim Anbieter." }, 503);
    let b: any = {}; try { b = await req.json(); } catch {}
    const firma = String(b.firma || "").trim().slice(0, 120), name = String(b.name || "").trim().slice(0, 80), email = normEmail(b.email);
    if (!firma) return json({ error: "Bitte den Firmennamen angeben." }, 400);
    if (!validEmail(email)) return json({ error: "Bitte eine gültige E-Mail-Adresse angeben." }, 400);
    if (!b.agb) return json({ error: "Bitte AGB und Datenschutzhinweise bestätigen." }, 400);
    if ((await db.sql`SELECT 1 FROM users WHERE email = ${email}`).length) return json({ error: "Diese E-Mail-Adresse hat schon einen Zugang. Bitte melde dich an." }, 409);
    const tax = Netlify.env.get("STRIPE_TAX_RATE");
    let s: any;
    try {
      // Falls statt der Preis-ID (price_…) die Produkt-ID (prod_…) hinterlegt ist: Standardpreis des Produkts nehmen
      let preis = String(Netlify.env.get("STRIPE_PRICE_ID") || "").trim();
      if (preis.startsWith("prod_")) {
        const p = await stripe("GET", `products/${preis}`);
        preis = typeof p.default_price === "string" ? p.default_price : p.default_price?.id || "";
        if (!preis) throw new Error("Das Produkt hat keinen Standardpreis.");
      }
      s = await stripe("POST", "checkout/sessions", {
      mode: "subscription",
      line_items: [{ price: preis, quantity: 1, tax_rates: tax ? [tax] : undefined }],
      customer_email: email,
      billing_address_collection: "required",
      tax_id_collection: { enabled: "true" },
      // Ohne eigenen Steuersatz rechnet Stripe Tax die Umsatzsteuer automatisch (inkl. Reverse Charge bei EU-Firmen mit USt-IdNr.)
      automatic_tax: tax ? undefined : { enabled: "true" },
      allow_promotion_codes: "true",
      locale: "de",
      metadata: { firma, name, email },
      subscription_data: { metadata: { firma, email } },
      consent_collection: undefined,
      success_url: `${origin(req)}/kaufen.html?fertig={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin(req)}/kaufen.html?abgebrochen=1`,
    }); } catch (e: any) { console.error("Stripe Checkout:", e?.message); return json({ error: "Die Bezahlseite konnte gerade nicht geöffnet werden. Bitte versuche es in ein paar Minuten noch einmal oder schreib uns an info@inhalto.de." }, 502); }
    return json({ url: s.url });
  }

  /* ---------- Danke-Seite: Zugang abholen ---------- */
  if (aktion === "status" && req.method === "GET") {
    const sid = new URL(req.url).searchParams.get("session_id") || "";
    if (!/^cs_[A-Za-z0-9_]{10,}$/.test(sid)) return json({ error: "Ungültig." }, 400);
    let k = (await db.sql`SELECT * FROM kauf WHERE session_id = ${sid}`)[0];
    if (!k) {
      // Webhook evtl. noch unterwegs: Sitzung direkt bei Stripe prüfen und Zugang anlegen
      if (!stripeReady()) return json({ bereit: false });
      const s = await stripe("GET", `checkout/sessions/${sid}`);
      if (s.status !== "complete") return json({ bereit: false });
      await zugangAnlegen(db, s);
      k = (await db.sql`SELECT * FROM kauf WHERE session_id = ${sid}`)[0];
      if (!k) return json({ bereit: false });
    }
    if (!k.pw_enc) return json({ bereit: true, email: k.email, schonAbgeholt: true });
    const pw = unseal(k.pw_enc);
    await db.sql`UPDATE kauf SET pw_enc = NULL WHERE session_id = ${sid}`;
    if (Date.now() - new Date(k.created_at).getTime() > 48 * 3600e3) return json({ bereit: true, email: k.email, schonAbgeholt: true });
    await setSessionCookie(context, k.user_id);
    return json({ bereit: true, email: k.email, passwort: pw });
  }

  /* ---------- Kundenportal ---------- */
  if (aktion === "portal" && req.method === "POST") {
    if (!sameOrigin(req)) return json({ error: "Nicht erlaubt." }, 403);
    const who = await readSession(context, req); if (!who) return unauthorized();
    if (who.role !== "inhaber") return forbidden();
    const t = (await db.sql`SELECT stripe_customer FROM tenants WHERE id = ${who.tenant}`)[0];
    if (!t?.stripe_customer) return json({ error: "Für deine Firma gibt es kein Online-Abo. Bitte wende dich an den Anbieter." }, 404);
    const p = await stripe("POST", "billing_portal/sessions", { customer: t.stripe_customer, return_url: `${origin(req)}/konto.html`, locale: "de" });
    return json({ url: p.url });
  }

  /* ---------- Webhook ---------- */
  if (aktion === "webhook" && req.method === "POST") {
    const raw = await req.text();
    if (!verifyWebhook(raw, req.headers.get("stripe-signature"), Netlify.env.get("STRIPE_WEBHOOK_SECRET") || "")) return json({ error: "Signatur ungültig." }, 400);
    const ev = JSON.parse(raw); const o = ev.data?.object || {};
    try {
      if (ev.type === "checkout.session.completed" && o.mode === "subscription") await zugangAnlegen(db, o);
      else if (ev.type === "invoice.paid") {
        const subId = o.subscription || o.parent?.subscription_details?.subscription;
        const end = o.lines?.data?.map((l: any) => l.period?.end).filter(Boolean).sort().pop();
        if (subId && end) await db.sql`UPDATE tenants SET status = 'aktiv', bezahlt_bis = ${new Date(end * 1000).toISOString().slice(0, 10)} WHERE stripe_subscription = ${subId}`;
      }
      else if (ev.type === "customer.subscription.updated" || ev.type === "customer.subscription.deleted") {
        const aus = ev.type === "customer.subscription.deleted" || ["canceled", "unpaid", "incomplete_expired"].includes(o.status);
        if (aus) await db.sql`UPDATE tenants SET status = 'gesperrt' WHERE stripe_subscription = ${o.id}`;
        else if (o.status === "active") await db.sql`UPDATE tenants SET status = 'aktiv', bezahlt_bis = COALESCE(${periodEnd(o)}, bezahlt_bis) WHERE stripe_subscription = ${o.id}`;
      }
    } catch (e) { console.error("webhook", ev.type, e); return json({ error: "Fehler" }, 500); }
    return json({ ok: true });
  }

  return json({ error: "Unbekannte Aktion." }, 404);
};

// Firma + Inhaber anlegen (einmal je Abo; doppelte Ereignisse werden ignoriert)
async function zugangAnlegen(db: any, s: any) {
  const subId = s.subscription, custId = s.customer;
  if (!subId) return;
  if ((await db.sql`SELECT 1 FROM tenants WHERE stripe_subscription = ${subId}`).length) return;
  const md = s.metadata || {};
  const email = normEmail(md.email || s.customer_details?.email || s.customer_email);
  const firma = String(md.firma || s.customer_details?.name || email).slice(0, 120);
  let bis: string | null = null;
  try { bis = periodEnd(await stripe("GET", `subscriptions/${subId}`)); } catch {}
  const vorhanden = (await db.sql`SELECT id, tenant_id FROM users WHERE email = ${email}`)[0];
  if (vorhanden) { // bestehender Kunde zahlt jetzt online
    await db.sql`UPDATE tenants SET stripe_customer = ${custId}, stripe_subscription = ${subId}, status = 'aktiv', bezahlt_bis = ${bis} WHERE id = ${vorhanden.tenant_id}`;
    await db.sql`INSERT INTO kauf (session_id, tenant_id, user_id, email) VALUES (${s.id}, ${vorhanden.tenant_id}, ${vorhanden.id}, ${email}) ON CONFLICT DO NOTHING`;
    return;
  }
  const tid = "k" + newId(6), uid = newId(), pw = newPassword();
  await db.sql`INSERT INTO tenants (id, name, bezahlt_bis, stripe_customer, stripe_subscription, notiz) VALUES (${tid}, ${firma}, ${bis}, ${custId}, ${subId}, ${"Online gekauft " + new Date().toISOString().slice(0, 10)})`;
  await db.sql`INSERT INTO users (id, tenant_id, email, name, pw_hash, role) VALUES (${uid}, ${tid}, ${email}, ${String(md.name || "").slice(0, 80) || null}, ${hashPassword(pw)}, 'inhaber')`;
  await db.sql`INSERT INTO kauf (session_id, tenant_id, user_id, email, pw_enc) VALUES (${s.id}, ${tid}, ${uid}, ${email}, ${seal(pw)}) ON CONFLICT DO NOTHING`;
}

export const config: Config = {
  path: "/api/kauf/:aktion",
};

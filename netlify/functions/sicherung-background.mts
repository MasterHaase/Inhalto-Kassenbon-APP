// Hintergrundfunktion (bis 15 Minuten): führt die Datensicherung aus. Aufruf nur mit gültigem Nachweis.
import type { Context } from "@netlify/functions";
import { sicherungLaufen, laufTokenOk } from "../lib/sicherung.mts";

export default async (req: Request, _context: Context) => {
  const ts = Number(req.headers.get("x-ts")), t = req.headers.get("x-lauf") || "";
  if (req.method !== "POST" || !laufTokenOk(ts, t)) return new Response("Nicht erlaubt", { status: 403 });
  try { console.log("Sicherung:", await sicherungLaufen()); } catch (e) { console.error("Sicherung fehlgeschlagen", e); }
  return new Response(null, { status: 202 });
};

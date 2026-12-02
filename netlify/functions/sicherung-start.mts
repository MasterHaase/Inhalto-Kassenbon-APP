// Zeitplan: jede Nacht um 2:30 Uhr (UTC) die Datensicherung starten
import type { Config } from "@netlify/functions";
import { starteSicherung } from "../lib/sicherung.mts";

export default async () => {
  const origin = Netlify.env.get("URL") || "https://kassenbon.inhalto.de";
  console.log("Sicherung gestartet:", await starteSicherung(origin));
};

export const config: Config = { schedule: "30 2 * * *" };

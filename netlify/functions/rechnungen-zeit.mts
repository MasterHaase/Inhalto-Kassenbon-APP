// Zeitplan: stündlich (Minute 17) Rechnungen aus den verbundenen Postfächern holen und an DATEV senden
import type { Config } from "@netlify/functions";
import { rLaufStarten } from "../lib/rlauf.mts";

export default async () => {
  const origin = Netlify.env.get("URL") || "https://kassenbon.inhalto.de";
  console.log("Rechnungen gestartet:", await rLaufStarten(origin));
};
export const config: Config = { schedule: "17 * * * *" };

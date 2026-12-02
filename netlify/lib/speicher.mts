// Dateispeicher (Netlify Blobs) in Frankfurt (eu-central-1).
// Ältere Dateien liegen noch im Standardbereich us-east-2: Beim Lesen wird dort nachgesehen und die Datei
// nach Frankfurt kopiert; die tägliche Sicherung kopiert den Rest und löscht danach die alte Kopie.
import { getStore } from "@netlify/blobs";

export const EU = "eu-central-1";
export const eu = (name = "files") => getStore({ name, consistency: "strong", region: EU });
export const alt = (name = "files") => getStore({ name, consistency: "strong", region: "us-east-2" });

export async function holen(key: string): Promise<ArrayBuffer | null> {
  const b = await eu().get(key, { type: "arrayBuffer" });
  if (b) return b;
  const a = await alt().get(key, { type: "arrayBuffer" });
  if (a) await eu().set(key, a); // beim ersten Lesen nach Frankfurt umziehen
  return a;
}
export const ablegen = (key: string, data: ArrayBuffer) => eu().set(key, data);
export async function entfernen(key: string) { await eu().delete(key); await alt().delete(key); }

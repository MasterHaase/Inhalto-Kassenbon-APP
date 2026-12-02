// Eine gemeinsame Datenbankverbindung je Funktionsinstanz (nicht bei jeder Anfrage neu aufbauen)
import { getDatabase } from "@netlify/database";
let _db: ReturnType<typeof getDatabase> | null = null;
export const dbx = () => (_db ??= getDatabase());

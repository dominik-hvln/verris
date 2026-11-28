"use server";

import { adminApi } from "@/lib/api";

/**
 * Paczka 137 — „Serwer WWW” na karcie węzła (apps/api/src/servers/stos-wezla.admin.controller.ts,
 * GET/PATCH /admin/servers/:id/serwer-www, tylko ADMIN). `null` = z manifestu floty.
 */
export type SerwerWww = "apache" | "litespeed" | null;
export interface StanSerwerWww {
  serwerWww: SerwerWww;
  efektywny: string;
  manifest: string;
  profil?: { id: string } | null;
}
export type WynikSerwerWww = { ok: true; stan: StanSerwerWww } | { ok: false; error: string };

const adres = (id: string) => `/admin/servers/${encodeURIComponent(id)}/serwer-www`;
const blad = (err: unknown) => (err instanceof Error ? err.message : "Nie udało się. Spróbuj ponownie.");

export async function stanSerwerWwwAction(serverId: string): Promise<WynikSerwerWww> {
  try {
    return { ok: true, stan: await adminApi<StanSerwerWww>(adres(serverId)) };
  } catch (err) {
    return { ok: false, error: blad(err) };
  }
}

export async function ustawSerwerWwwAction(serverId: string, serwerWww: SerwerWww, uruchomProfil: boolean): Promise<WynikSerwerWww> {
  try {
    return { ok: true, stan: await adminApi<StanSerwerWww>(adres(serverId), { method: "PATCH", body: { serwerWww, uruchomProfil } }) };
  } catch (err) {
    return { ok: false, error: blad(err) };
  }
}

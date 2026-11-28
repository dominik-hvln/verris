"use server";

import { revalidatePath } from "next/cache";
import { adminApi } from "@/lib/api";

/**
 * Paczka 137 — wyciszenie węzła z karty (apps/api/src/status/wyciszenie-wezla.ts,
 * PUT /admin/status/servers/:id/wyciszenie, tylko ADMIN). `wyciszonyDo: null` = wyłącz.
 */
export interface StanWyciszenia {
  wyciszonyDo: string | null;
  wyciszeniePowod: string | null;
  kontaPlacace: number;
}
export type WynikWyciszenia = { ok: true; stan: StanWyciszenia } | { ok: false; error: string };

export async function ustawWyciszenieAction(serverId: string, wyciszonyDo: string | null, powod?: string): Promise<WynikWyciszenia> {
  try {
    const stan = await adminApi<StanWyciszenia>(`/admin/status/servers/${encodeURIComponent(serverId)}/wyciszenie`, {
      method: "PUT",
      body: { wyciszonyDo, powod },
    });
    revalidatePath(`/nodes/${serverId}`);
    return { ok: true, stan };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "Nie udało się. Spróbuj ponownie." };
  }
}

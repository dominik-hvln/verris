import type { Prisma } from '@verris/database';

/**
 * Paczka 137 — wyciszenie węzła: czyste funkcje bez zależności (używane przez status, alarmy, metryki, SLA).
 * Opis zachowania: wyciszenie-wezla.ts.
 */

/** Najdłuższe wyciszenie jednym ruchem — dłuższe trzeba świadomie przedłużyć (wpis w dzienniku). */
export const WYCISZENIE_MAKS_DNI = 30;

export function wezelWyciszony(s: { wyciszonyDo?: Date | null } | null | undefined, teraz: Date = new Date()): boolean {
  return !!s?.wyciszonyDo && s.wyciszonyDo.getTime() > teraz.getTime();
}

/** Filtr Prisma: węzeł NIE jest teraz wyciszony. */
export function niewyciszonyWhere(teraz: Date = new Date()): Prisma.ServerWhereInput {
  return { OR: [{ wyciszonyDo: null }, { wyciszonyDo: { lte: teraz } }] };
}

/** Incydent otwarty w czasie wyciszenia (detectionMeta.wyciszony) — bez webhooków i poza publiczną historią. */
export function incydentWyciszony(detectionMeta: unknown): boolean {
  return !!detectionMeta && typeof detectionMeta === 'object' && (detectionMeta as { wyciszony?: unknown }).wyciszony === true;
}


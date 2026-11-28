import type { ProbeKind } from '@verris/database';

/**
 * Publiczna strona statusu — czyste funkcje: surowe próbki sond (kubełki 1-min) → paski dni,
 * procent dostępności, zdarzenia bez nazw węzłów. Bez bazy, żeby dało się testować.
 */

/** MAINTENANCE — dzień z oknem planowanych prac, w którym nie było awarii. */
export type StanDnia = 'OK' | 'DEGRADED' | 'DOWN' | 'NO_DATA' | 'MAINTENANCE';

/**
 * Usługi widoczne klientom. SSH i DA_API to sondy wewnętrzne (węzeł / panel hostingowy),
 * nie mapują się na usługę, którą klient rozpoznaje — nie trafiają na publiczną stronę.
 */
export const USLUGI_PUBLICZNE: ReadonlyArray<{ key: string; name: string; kinds: readonly ProbeKind[] }> = [
  { key: 'strony', name: 'Strony klientów', kinds: ['HTTP', 'HTTPS'] },
  { key: 'poczta', name: 'Poczta', kinds: ['SMTP', 'IMAP', 'POP3'] },
  { key: 'bazy', name: 'Bazy danych', kinds: ['MYSQL'] },
  { key: 'dns', name: 'DNS', kinds: ['DNS'] },
];

export function uslugaDlaRodzaju(kind: ProbeKind) {
  return USLUGI_PUBLICZNE.find((u) => u.kinds.includes(kind)) ?? null;
}

/** Usługi platformy — sondy bez węzła, rozpoznawane po `ServiceProbe.grupa`. Na stronie statusu przed usługami węzłów. */
export const USLUGI_PLATFORMY: ReadonlyArray<{ key: string; name: string }> = [
  { key: 'panel', name: 'Panel klienta' },
  { key: 'www', name: 'Strona verris.pl' },
  { key: 'api', name: 'API' },
];

/** Usługa publiczna sondy: platformy po `grupa` (sonda bez węzła), węzła po rodzaju. null = sonda wewnętrzna. */
export function uslugaSondy(p: { serverId: string | null; grupa: string | null; kind: ProbeKind }) {
  if (p.serverId === null) return USLUGI_PLATFORMY.find((u) => u.key === p.grupa) ?? null;
  return uslugaDlaRodzaju(p.kind);
}

/** Suma próbek z jednego dnia / godziny. `latencyWeighted` = Σ(avgLatencyMs × totalCount). */
export interface Kubelek {
  total: number;
  success: number;
  latencyWeighted: number;
}

export interface WierszKubelka extends Kubelek {
  /** 'YYYY-MM-DD' (dzień czasu polskiego) albo ISO godziny UTC. */
  key: string;
}

export interface DzienDto {
  date: string;
  state: StanDnia;
  uptimePct: number | null;
  avgLatencyMs: number | null;
}

export interface GodzinaDto {
  hour: string;
  avgLatencyMs: number | null;
}

/** Progi dnia: ≥99,9% działa; ≥99% spowolnienie (do ~14 min błędów); niżej awaria. Dzień bez próbek = brak danych. */
export function stanDnia(k: Kubelek | undefined): StanDnia {
  if (!k || k.total <= 0) return 'NO_DATA';
  // Arytmetyka całkowita — granice 99,9% i 99% nie zależą od błędów zmiennoprzecinkowych.
  if (k.success * 1000 >= k.total * 999) return 'OK';
  if (k.success * 100 >= k.total * 99) return 'DEGRADED';
  return 'DOWN';
}

/** Procent z obcięciem do 2 miejsc (nigdy nie zaokrągla 99,996 do 100). null = brak próbek. */
export function procentDostepnosci(kubelki: Array<Kubelek | undefined>): number | null {
  const { total, success } = lacz(kubelki);
  if (total <= 0) return null;
  return Math.floor((success / total) * 10000 + 1e-6) / 100;
}

/** Suma kubełków (np. godzin doby) w jeden. */
export function lacz(kubelki: Array<Kubelek | undefined>): Kubelek {
  const suma: Kubelek = { total: 0, success: 0, latencyWeighted: 0 };
  for (const k of kubelki) {
    if (!k) continue;
    suma.total += k.total;
    suma.success += k.success;
    suma.latencyWeighted += k.latencyWeighted;
  }
  return suma;
}

export function sredniCzas(k: Kubelek | undefined): number | null {
  return k && k.total > 0 ? Math.round(k.latencyWeighted / k.total) : null;
}

/** Scala wiersze (np. z wielu sond jednej usługi) po kluczu dnia/godziny. */
export function scalPoKluczu(wiersze: WierszKubelka[]): Map<string, Kubelek> {
  const m = new Map<string, Kubelek>();
  for (const w of wiersze) {
    const k = m.get(w.key) ?? { total: 0, success: 0, latencyWeighted: 0 };
    k.total += w.total;
    k.success += w.success;
    k.latencyWeighted += w.latencyWeighted;
    m.set(w.key, k);
  }
  return m;
}

/**
 * Paczka 137 — historia usługi węzłów ważona węzłami, nie sondami. Dotąd próbki wszystkich sond usługi szły do jednego
 * worka: węzeł z trzema ręcznymi sondami ważył trzy razy tyle co węzeł z jedną, a gdy sonda była jedna, jej węzeł
 * „był” całą usługą. Teraz w każdym dniu/godzinie każda jednostka (węzeł albo grupa sond platformy) ma ten sam
 * udział: dostępność = średnia dostępności jednostek, a liczba próbek (mianownik) zostaje jak była. Przy jednej
 * jednostce wynik jest identyczny jak wcześniej. `success` zaokrąglone do całości — progi `stanDnia` liczą na liczbach
 * całkowitych.
 */
export function scalPoJednostkach(wiersze: Array<WierszKubelka & { jednostka: string }>): Map<string, Kubelek> {
  const poKluczu = new Map<string, Map<string, Kubelek>>();
  for (const w of wiersze) {
    const jednostki = poKluczu.get(w.key) ?? new Map<string, Kubelek>();
    const k = jednostki.get(w.jednostka) ?? { total: 0, success: 0, latencyWeighted: 0 };
    k.total += w.total;
    k.success += w.success;
    k.latencyWeighted += w.latencyWeighted;
    jednostki.set(w.jednostka, k);
    poKluczu.set(w.key, jednostki);
  }
  const wynik = new Map<string, Kubelek>();
  for (const [klucz, jednostki] of poKluczu) {
    const zDanymi = [...jednostki.values()].filter((k) => k.total > 0);
    if (!zDanymi.length) continue;
    const total = zDanymi.reduce((a, k) => a + k.total, 0);
    const udzial = zDanymi.reduce((a, k) => a + k.success / k.total, 0) / zDanymi.length;
    const opoznienie = zDanymi.reduce((a, k) => a + k.latencyWeighted / k.total, 0) / zDanymi.length;
    wynik.set(klucz, { total, success: Math.round(total * udzial), latencyWeighted: total * opoznienie });
  }
  return wynik;
}

/** Stan usługi na jednym węźle; MAINTENANCE = węzeł wyciszony przez operatora (Server.wyciszonyDo). */
export type StanWezla = 'OK' | 'DEGRADED' | 'DOWN' | 'MAINTENANCE';
export type StanUslugi = 'OK' | 'DEGRADED' | 'DOWN' | 'MAINTENANCE';

const CZEGO_DOTYCZY: Record<string, string> = { strony: 'stron', poczta: 'skrzynek', bazy: 'baz danych', dns: 'domen' };

/**
 * Paczka 137 — stan usługi węzłów z wielu węzłów. Dotąd jedna sonda DOWN = cała usługa DOWN („awaria” na czerwono
 * dla wszystkich klientów). Teraz: wszystkie węzły DOWN = awaria; część DOWN = DEGRADED z komunikatem, że problem
 * dotyczy części stron; węzły wyciszone nie liczą się do stanu (gdy wyciszone są wszystkie — prace serwisowe).
 */
export function stanUslugiWezlow(klucz: string, stany: StanWezla[]): { state: StanUslugi; komunikat: string | null } {
  const zywe = stany.filter((s) => s !== 'MAINTENANCE');
  const wyciszone = stany.length - zywe.length;
  if (!zywe.length) return { state: wyciszone ? 'MAINTENANCE' : 'OK', komunikat: wyciszone ? 'Trwają prace serwisowe.' : null };
  const down = zywe.filter((s) => s === 'DOWN').length;
  if (down === zywe.length) return { state: 'DOWN', komunikat: null };
  if (down > 0) {
    return { state: 'DEGRADED', komunikat: `Problem dotyczy części ${CZEGO_DOTYCZY[klucz] ?? 'usług'} – pozostałe działają.` };
  }
  if (zywe.some((s) => s === 'DEGRADED')) return { state: 'DEGRADED', komunikat: null };
  return { state: 'OK', komunikat: wyciszone ? 'Część serwerów jest w pracach serwisowych – pozostałe działają.' : null };
}

/** Dzień kalendarzowy w Europe/Warsaw jako 'YYYY-MM-DD' (granice dni zgodne z SQL w StatusService). */
export function dzienWarszawski(t: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Warsaw' }).format(t);
}

/** `n` kolejnych dni kończących się na `dzis`, rosnąco. Arytmetyka na dacie UTC — odporna na zmianę czasu. */
export function dniWstecz(dzis: string, n: number): string[] {
  const [y, m, d] = dzis.split('-').map(Number);
  return Array.from({ length: n }, (_, i) => {
    const t = new Date(Date.UTC(y, m - 1, d - (n - 1 - i)));
    return t.toISOString().slice(0, 10);
  });
}

/** `n` kolejnych początków godzin UTC kończących się na bieżącej godzinie, rosnąco (ISO). */
export function godzinyWstecz(teraz: Date, n: number): string[] {
  const koniec = Math.floor(teraz.getTime() / 3_600_000) * 3_600_000;
  return Array.from({ length: n }, (_, i) => new Date(koniec - (n - 1 - i) * 3_600_000).toISOString());
}

/**
 * Dzień z planowanymi pracami: działający albo spowolniony (prace zwykle spowalniają) dostaje stan MAINTENANCE.
 * Awaria zostaje awarią — prace jej nie tłumaczą; brak danych zostaje brakiem danych.
 */
export function stanDniaZPracami(stan: StanDnia, prace: boolean): StanDnia {
  return prace && (stan === 'OK' || stan === 'DEGRADED') ? 'MAINTENANCE' : stan;
}

/** Dni z listy `dni` (czas polski), w które trwało którekolwiek okno prac `[od, do)`. */
export function dniPrac(okna: Array<{ od: Date; do: Date }>, dni: string[]): Set<string> {
  const wynik = new Set<string>();
  for (const o of okna) {
    const pierwszy = dzienWarszawski(o.od);
    const ostatni = dzienWarszawski(new Date(Math.max(o.od.getTime(), o.do.getTime() - 1)));
    for (const d of dni) if (d >= pierwszy && d <= ostatni) wynik.add(d);
  }
  return wynik;
}

export function paskiDni(dni: string[], kubelki: Map<string, Kubelek>, prace: Set<string> = new Set()): DzienDto[] {
  return dni.map((date) => {
    const k = kubelki.get(date);
    return {
      date,
      state: stanDniaZPracami(stanDnia(k), prace.has(date)),
      uptimePct: procentDostepnosci([k]),
      avgLatencyMs: sredniCzas(k),
    };
  });
}

export function seriaGodzin(godziny: string[], kubelki: Map<string, Kubelek>): GodzinaDto[] {
  return godziny.map((hour) => ({ hour, avgLatencyMs: sredniCzas(kubelki.get(hour)) }));
}

export interface ZdarzenieDto {
  id: string;
  service: string;
  severity: 'MINOR' | 'MAJOR';
  status: 'OPEN' | 'RESOLVED';
  title: string;
  publicMessage: string | null;
  startedAt: string;
  resolvedAt: string | null;
  durationMinutes: number | null;
}

/**
 * Awaria węzła odpala kilka sond tej samej usługi (HTTP + HTTPS, kilka węzłów) — dla klienta to jedno
 * zdarzenie. Scala zdarzenia tej samej usługi, o tym samym tytule, których przedziały się nakładają.
 */
export function zbijDuplikaty(zdarzenia: ZdarzenieDto[]): ZdarzenieDto[] {
  const wynik: ZdarzenieDto[] = [];
  const koniec = (z: ZdarzenieDto) => (z.resolvedAt ? Date.parse(z.resolvedAt) : Infinity);
  const posortowane = [...zdarzenia].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  for (const z of posortowane) {
    const dubel = wynik.find(
      (w) =>
        w.service === z.service &&
        w.title === z.title &&
        Date.parse(z.startedAt) <= koniec(w) &&
        Date.parse(w.startedAt) <= koniec(z),
    );
    if (!dubel) {
      wynik.push({ ...z });
      continue;
    }
    if (Date.parse(z.startedAt) < Date.parse(dubel.startedAt)) dubel.startedAt = z.startedAt;
    if (koniec(z) > koniec(dubel)) {
      dubel.resolvedAt = z.resolvedAt;
      dubel.status = z.status;
    }
    if (z.severity === 'MAJOR') dubel.severity = 'MAJOR';
    dubel.publicMessage ??= z.publicMessage;
    dubel.durationMinutes = dubel.resolvedAt
      ? Math.round((Date.parse(dubel.resolvedAt) - Date.parse(dubel.startedAt)) / 60000)
      : null;
  }
  return wynik.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

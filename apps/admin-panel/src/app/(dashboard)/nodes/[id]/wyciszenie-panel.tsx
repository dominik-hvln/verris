"use client";

import { useState, useTransition } from "react";
import { BellOff, Bell, Loader2 } from "lucide-react";
import { ustawWyciszenieAction } from "./wyciszenie-actions";
import { PoleDaty } from "@/components/pole-daty";

interface Props {
  serverId: string;
  wyciszonyDo: string | null;
  wyciszeniePowod: string | null;
  /** Czas renderowania strony (ms) — z serwera, żeby komponent nie wołał Date.now() w trakcie renderu. */
  teraz: number;
}

/** Domyślnie 7 dni od teraz, pełna godzina, w formacie PoleDaty z godziną („2026-12-06T12:00”, czas lokalny). */
export function domyslnyKoniec(teraz: number): string {
  const d = new Date(teraz + 7 * 86_400_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:00`;
}

/**
 * Paczka 137 — wyciszenie węzła (np. testowego bez licencji LiteSpeed): do wybranej daty bez e-maili i ntfy, bez
 * alertów Grafany i bez czerwonego statusu publicznego (węzeł jako „prace serwisowe”). SLA klientów tego węzła liczy
 * się dalej (§15 Regulaminu) — wyciszenie to nie zapowiedziana konserwacja.
 */
export function WyciszeniePanel({ serverId, wyciszonyDo, wyciszeniePowod, teraz }: Props) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [koniec, setKoniec] = useState(() => domyslnyKoniec(teraz));
  const [powod, setPowod] = useState(wyciszeniePowod ?? "");
  const aktywne = !!wyciszonyDo && new Date(wyciszonyDo).getTime() > teraz;

  const wlacz = () => {
    setError(null);
    setInfo(null);
    if (powod.trim().length < 3) {
      setError("Podaj powód – trafi do dziennika.");
      return;
    }
    const data = new Date(koniec);
    if (Number.isNaN(data.getTime())) {
      setError("Podaj datę końca wyciszenia.");
      return;
    }
    startTransition(async () => {
      const r = await ustawWyciszenieAction(serverId, data.toISOString(), powod.trim());
      if (!r.ok) setError(r.error);
      else if (r.stan.kontaPlacace > 0)
        setInfo(`Na węźle są opłacone usługi (${r.stan.kontaPlacace}) – ich SLA i rekompensaty liczą się mimo wyciszenia.`);
    });
  };
  const wylacz = () => {
    setError(null);
    setInfo(null);
    startTransition(async () => {
      const r = await ustawWyciszenieAction(serverId, null);
      if (!r.ok) setError(r.error);
    });
  };

  return (
    <div className="rounded-2xl border border-white/10 bg-black/40 backdrop-blur-md p-5 space-y-4">
      <div className="flex items-center gap-2 text-sm font-semibold text-white">
        <BellOff className="h-4 w-4 text-sky-300" />
        Wyciszenie węzła
      </div>
      <p className="text-xs text-muted-foreground">
        Do wybranej daty: alarmy tylko w panelu (bez e-maili i ntfy), bez alertów Grafany, a na stronie statusu węzeł to
        „prace serwisowe”, nie awaria. Sondy dalej mierzą, a SLA i rekompensaty klientów tego węzła liczą się normalnie.
      </p>
      {aktywne ? (
        <div className="space-y-3">
          <div className="rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-2 text-sm text-sky-100 space-y-1">
            <div className="font-bold">Wyciszony do {new Date(wyciszonyDo!).toLocaleString("pl-PL")}</div>
            {wyciszeniePowod ? (
              <div className="text-xs">
                <span className="text-sky-200/80">Powód:</span> {wyciszeniePowod}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            onClick={wylacz}
            disabled={pending}
            className="inline-flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-2 text-sm font-medium text-emerald-200 hover:bg-emerald-500/20 disabled:opacity-50"
          >
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Bell className="h-4 w-4" />}
            Wyłącz wyciszenie
          </button>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="space-y-1 text-xs text-muted-foreground">
            <span>Do kiedy (najwyżej 30 dni)</span>
            <PoleDaty zGodzina value={koniec} onChange={setKoniec} aria-label="Koniec wyciszenia" placeholder="Data i godzina końca" />
          </div>
          <textarea
            aria-label="Powód wyciszenia"
            value={powod}
            onChange={(e) => setPowod(e.target.value)}
            placeholder="np. węzeł testowy – licencja LiteSpeed po becie"
            rows={2}
            className="w-full bg-white/5 border border-white/10 rounded-lg px-3 py-2 text-sm text-white"
          />
          <button
            type="button"
            onClick={wlacz}
            disabled={pending}
            className="inline-flex items-center gap-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-4 py-2 text-sm font-medium text-sky-200 hover:bg-sky-500/20 disabled:opacity-50"
          >
            {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <BellOff className="h-4 w-4" />}
            Wycisz węzeł
          </button>
        </div>
      )}
      {info ? <p className="text-xs text-amber-200">{info}</p> : null}
      {error ? <p className="text-xs text-rose-300">{error}</p> : null}
    </div>
  );
}

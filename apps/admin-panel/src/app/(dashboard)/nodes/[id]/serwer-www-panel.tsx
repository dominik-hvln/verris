"use client";

import { useEffect, useId, useState, useTransition } from "react";
import { Globe, Loader2 } from "lucide-react";
import { potwierdz } from "@/components/potwierdz";
import { Checkbox } from "@/components/checkbox";
import { stanSerwerWwwAction, ustawSerwerWwwAction, type SerwerWww, type StanSerwerWww } from "./serwer-www-actions";

/**
 * Paczka 137 — serwer WWW węzła na czas bety bez licencji LiteSpeed. Nadpisanie trafia do VERRIS_WEBSERVER
 * w /etc/verris-stack.env węzła (agent co minutę); oprogramowanie przełącza profil hostingu z przebudową.
 * Runbook: docs/ops/RUNBOOK_WEZEL_TYMCZASOWO_APACHE.md.
 */
const OPCJE: { v: SerwerWww; nazwa: string; opis: string }[] = [
  { v: null, nazwa: "Z manifestu floty", opis: "Jak cała flota (domyślnie LiteSpeed)." },
  {
    v: "apache",
    nazwa: "Apache – tymczasowo (bez licencji LiteSpeed)",
    opis: "Apache z CloudLinux mod_lsapi, PHP alt-php – PHP Selector, CageFS i limity LVE działają. Bez LSCache i ochrony L7 LiteSpeed.",
  },
  { v: "litespeed", nazwa: "LiteSpeed", opis: "Jawnie LiteSpeed – po zakupie licencji (powrót z trybu tymczasowego)." },
];

const SKUTKI: Record<string, string> = {
  apache:
    "Węzeł przejdzie na Apache: profil hostingu przebuduje serwer WWW (CustomBuild: apache, PHP przez mod_lsapi), wyłączy LiteSpeed i włączy httpd. " +
    "Strony klientów mogą być niedostępne przez kilka–kilkanaście minut przebudowy. LSCache i ochrona L7 LiteSpeed nie działają do powrotu. " +
    "Przed zmianą zrób kopię options.conf i konfiguracji (runbook).",
  litespeed:
    "Węzeł wróci na LiteSpeed: profil hostingu przebuduje serwer WWW (CustomBuild: litespeed). Wymaga ważnej licencji LiteSpeed – bez niej strony przestaną działać.",
  manifest: "Węzeł wróci do ustawienia z manifestu floty. Jeśli to inny serwer niż obecnie, profil hostingu przebuduje serwer WWW.",
};

export function SerwerWwwPanel({ serverId }: { serverId: string }) {
  const id = useId();
  const [stan, setStan] = useState<StanSerwerWww | null>(null);
  const [wybor, setWybor] = useState<SerwerWww>(null);
  const [profil, setProfil] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    void stanSerwerWwwAction(serverId).then((w) => {
      if (w.ok) {
        setStan(w.stan);
        setWybor(w.stan.serwerWww);
      } else setError(w.error);
    });
  }, [serverId]);

  // Okno potwierdzenia PRZED transition (React 19: okno otwarte w środku async transition się nie pokazuje).
  const zapisz = async () => {
    setError(null);
    setInfo(null);
    const ok = await potwierdz(`${SKUTKI[wybor ?? "manifest"]}${profil ? "" : " Bez zlecenia profilu zmieni się tylko manifest węzła – przebudowę uruchom później."}`, {
      tytul: "Zmienić serwer WWW węzła?",
      akcja: "Zmień serwer WWW",
      niebezpieczne: true,
    });
    if (!ok) return;
    startTransition(async () => {
      const w = await ustawSerwerWwwAction(serverId, wybor, profil);
      if (!w.ok) {
        setError(w.error);
        return;
      }
      setStan(w.stan);
      setInfo(w.stan.profil ? "Zapisano. Profil hostingu z przebudową jest w kolejce – postęp w sekcji „Profil hostingu”." : "Zapisano. Węzeł pobierze nowy manifest w ciągu minuty.");
    });
  };

  const bezZmian = stan !== null && wybor === stan.serwerWww;

  return (
    <div className="rounded-2xl border border-white/10 bg-black/40 backdrop-blur-md p-5 space-y-4">
      <div className="flex items-center gap-2 text-sm font-semibold text-white">
        <Globe className="h-4 w-4 text-sky-300" /> Serwer WWW
        {stan ? (
          <span className="text-xs font-normal text-muted-foreground">
            · teraz: <strong className="text-white">{stan.efektywny === "apache" ? "Apache (tymczasowo)" : "LiteSpeed"}</strong>
            {stan.serwerWww === null ? " z manifestu floty" : " – nadpisanie dla węzła"}
          </span>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        Tryb tymczasowy na czas bety bez licencji LiteSpeed. Po zakupie licencji wybierz „LiteSpeed” albo „Z manifestu floty” – jedno
        przełączenie wraca na LiteSpeed.
      </p>

      <fieldset className="space-y-2" disabled={pending || stan === null}>
        <legend className="sr-only">Serwer WWW węzła</legend>
        {OPCJE.map((o) => (
          <label key={o.v ?? "manifest"} className="flex items-start gap-3 cursor-pointer">
            <input
              type="radio"
              name={`${id}-serwer-www`}
              value={o.v ?? ""}
              checked={wybor === o.v}
              onChange={() => setWybor(o.v)}
              className="mt-1"
            />
            <span>
              <span className="block text-sm font-medium text-white">{o.nazwa}</span>
              <span className="text-xs text-muted-foreground">{o.opis}</span>
            </span>
          </label>
        ))}
      </fieldset>

      <label className="flex items-start gap-2 text-xs text-muted-foreground">
        <Checkbox className="mt-0.5" checked={profil} onChange={(e) => setProfil(e.target.checked)} disabled={pending} />
        <span>Od razu zleć profil hostingu z przebudową (bez tego zmienia się tylko manifest węzła).</span>
      </label>

      <button
        type="button"
        onClick={() => void zapisz()}
        disabled={pending || stan === null || bezZmian}
        className="inline-flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-sm font-medium text-amber-200 hover:bg-amber-500/20 disabled:opacity-50"
      >
        {pending ? <Loader2 className="h-4 w-4 animate-spin" /> : <Globe className="h-4 w-4" />}
        Zmień serwer WWW
      </button>

      {info ? <p className="text-xs text-emerald-300">{info}</p> : null}
      {error ? <p className="text-xs text-rose-300">{error}</p> : null}
    </div>
  );
}

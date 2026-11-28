import { bramkaStrony } from "@/lib/bramka-strony";
import { plForm } from "@/lib/pl";
import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, AlertCircle } from "lucide-react";
import { fetchServer } from "../actions";
import { ApproveServerButton } from "./approve-button";
import { BootstrapScriptPanel } from "./bootstrap-script-panel";
import { NodeBootstrapProgress } from "./node-bootstrap-progress";
import { DirectAdminConfigForm } from "./directadmin-form";
import { poczatkowaKonfiguracjaDa } from "./konfiguracja-da";
import { HostingProfilePanel } from "./hosting-profile-panel";
import { SondaDaPanel } from "./sonda-da-panel";
import { NodeStackReadinessPanel } from "./node-stack-readiness-panel";
import { DbUpgradePanel } from "./db-upgrade-panel";
import { WafPanel } from "./waf-panel";
import { MaintenanceToggle } from "./maintenance-toggle";
import { WyciszeniePanel } from "./wyciszenie-panel";
import { NodeStatusPanel } from "./node-status-panel";
import { CapacityPolicyPanel } from "./capacity-policy-panel";
import { WycofajMartwyPanel } from "./wycofaj-martwy-panel";
import { DrainPanel } from "./drain-panel";
import { NodeAuditPanel } from "./node-audit-panel";
import { NodeInsightsPanel } from "./node-insights-panel";
import { NameserversForm } from "./nameservers-form";
import { RegionForm } from "./region-form";
import { DaSsoButton } from "./da-sso-button";
import { NoweKontaButton } from "./nowe-konta-button";
import { AktualizujWezelButton } from "./aktualizuj-wezel-button";
import { OstatniaAktualizacja } from "./ostatnia-aktualizacja";
import { WezelPrzeglad } from "./wezel-przeglad";
import { DzialaniaWezla } from "./dzialania-wezla";
import { KolejkaWezlaPanel } from "./kolejka-wezla-panel";
import { PocztaWezlaPanel } from "./poczta-wezla-panel";
import { BlokadyIpWezlaPanel } from "./blokady-ip-wezla-panel";
import { UslugiWezlaPanel } from "./uslugi-wezla-panel";
import { StraznikPanel } from "./straznik-panel";
import { SerwerWwwPanel } from "./serwer-www-panel";
import { MalwareFlotyTabela, type MalwareFloty } from "@/components/malware-floty";
import { PrzekroczeniaLimitow, type Przekroczenia } from "@/components/przekroczenia-limitow";
import { ZgodnoscKontKarta, type ZgodnoscKont } from "./zgodnosc-kont";
import { adminApi } from "@/lib/api";
import { OnboardLivePanel } from "../wizard/onboard-panele";
import { KopieOffsiteWezla } from "@/components/kopie-offsite-wezla";
import { fetchPrognozaWezla, fetchPrzegladWezla } from "./przeglad-data";
import { PrognozaWezlaKarta } from "./prognoza-wezla";
import { listNodeTasks } from "../../provisioning-queue/data";
import { NodeTasksSection } from "../../provisioning-queue/node-tasks-section";
import { Okruszek } from "@/components/admin-shell";
import { wynik } from "@/components/blad-strony";
import { NieWczytano } from "@/components/nie-wczytano";
import { Pomoc } from "@/components/pomoc";
import { fetchStaffAccess } from "@/lib/staff-access";
import { blokadaAkcjiWezla, brakUprawnienia } from "@/lib/akcje/wezel";
import { WymagaUprawnienia } from "@/components/wymaga-uprawnienia";
import { Eyebrow, KARTA, Kpi, Pasek, Pigulka, RzadKpi, Zakladki } from "@/components/v2";

export const dynamic = "force-dynamic";

const SEKCJE = ["przeglad", "konta", "audyt", "zadania", "uslugi", "poczta", "bezpieczenstwo", "aktualizacje", "konfiguracja", "wycofanie"] as const;
type Sekcja = (typeof SEKCJE)[number];

const STATUS: Record<string, string> = {
  ACTIVE: "Aktywny",
  INIT: "Zakładanie",
  PENDING_APPROVAL: "Czeka na zatwierdzenie",
  MAINTENANCE: "Serwis",
  OFFLINE: "Offline",
  DEPROVISIONING: "Wycofywany",
};

/** MB → „41 GB” / „1,2 TB” (jak w makiecie). */
function rozmiar(mb: number | null | undefined, jednostka?: "GB" | "TB"): string {
  if (mb == null) return "–";
  const tb = (jednostka ?? (mb >= 1024 * 1024 ? "TB" : "GB")) === "TB";
  const v = mb / 1024 / (tb ? 1024 : 1);
  return v.toLocaleString("pl-PL", { maximumFractionDigits: v < 10 ? 1 : 0 });
}
const jednostkaDla = (mb: number | null | undefined) => (mb != null && mb >= 1024 * 1024 ? "TB" : "GB");
const proc = (a: number | null | undefined, b: number | null | undefined) => (a != null && b ? Math.min(100, Math.round((a / b) * 100)) : 0);

// Czas żądania (strona dynamiczna) — reguła purity nie przepuszcza Date.now() w ciele komponentu.
const chwila = () => Date.now();

export default async function ServerDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ sekcja?: string }>;
}) {
  const bramka = await bramkaStrony("/nodes/[id]");
  if (bramka) return bramka;
  const { id } = await params;
  const q = await searchParams;
  const sekcja: Sekcja = (SEKCJE as readonly string[]).includes(q.sekcja ?? "") ? (q.sekcja as Sekcja) : "przeglad";
  // Prognoza tylko na Przeglądzie: komentarz AI (raz na 24 h) nie jest liczony przy innych zakładkach.
  const [{ data: server, error }, p, prognoza, dostep] = await Promise.all([
    fetchServer(id),
    fetchPrzegladWezla(id),
    sekcja === "przeglad" ? fetchPrognozaWezla(id) : null,
    // Fala 1B — dostęp na każdej zakładce: przyciski w Aktualizacjach, Konfiguracji i Wycofaniu wyszarzone jak w „Działaniach”.
    fetchStaffAccess(),
  ]);
  if (!server) {
    if (error?.toLowerCase().includes("not found")) notFound();
    return (
      <div className="space-y-4">
        <Link href="/nodes" className="inline-flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="h-4 w-4" /> Wróć do listy
        </Link>
        <div className="flex items-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-sm text-rose-200">
          <AlertCircle className="h-4 w-4" /> {error ?? "Nie znaleziono węzła"}
        </div>
      </div>
    );
  }

  const isPending = server.status === "PENDING_APPROVAL";
  const canBootstrap = server.status === "INIT" || server.status === "PENDING_APPROVAL";
  // PB-31: bootstrap v2 trwa (np. faza TLS po handshake) albo zatrzymał się — postęp widoczny, akceptacja dopiero po DONE.
  const bootstrapTrwa = Boolean(server.bootstrapPhase) && server.bootstrapPhase !== "DONE";
  const teraz = chwila();
  const dziala = server.status === "ACTIVE" || server.status === "MAINTENANCE";
  const baza = `/nodes/${server.id}`;
  const nazwa = p?.nazwa ?? server.name ?? server.ipAddress;
  const z = p?.zasoby;
  const wezelAkcji = { id: server.id, status: server.status };
  const wymaga = (id: string) => blokadaAkcjiWezla(id, wezelAkcji, dostep);
  const zadania = sekcja === "zadania" ? await wynik(listNodeTasks(undefined, server.id)) : null;
  // F2.6 — konta tego węzła odbijające się od limitów (raport agenta verris-lve), na zakładce „Konta”.
  const przekroczenia = sekcja === "konta" ? await wynik(adminApi<Przekroczenia>(`/admin/servers/przekroczenia?wezel=${encodeURIComponent(server.id)}`)) : null;
  // H-16 — konta DA bez usługi (sieroty po przeniesieniu) i konta panelu, których nie ma na węźle.
  const zgodnosc = sekcja === "konta" ? await wynik(adminApi<ZgodnoscKont>(`/admin/servers/${encodeURIComponent(server.id)}/zgodnosc-kont`)) : null;
  // F3.2 — złośliwe pliki kont tego węzła (ostatnie wyniki skanera); bez ACCOUNT_DIAGNOSTICS_VIEW nie pytamy API.
  const malware =
    sekcja === "bezpieczenstwo" && !wymaga("malware-wezla") ? await wynik(adminApi<MalwareFloty>(`/admin/servers/malware?wezel=${encodeURIComponent(server.id)}`)) : null;

  return (
    <div className="flex flex-col gap-5">
      <Okruszek tekst={nazwa} mono />
      <div className="flex flex-wrap items-end gap-4">
        <div className="flex min-w-0 flex-col gap-2">
          <Eyebrow>
            Węzeł{server.region ? ` · ${server.region}` : ""} · {server.status === "INIT" ? "czeka na pierwsze połączenie" : server.ipAddress}
          </Eyebrow>
          {/* styl inline: reguła `.v2-skin h1` narzuca krój nagłówków, a makieta ma tu nazwę węzła monospace */}
          <h1 className="break-all text-[30px] tracking-[-0.02em] lg:text-[38px]" style={{ fontFamily: "var(--font-mono)", fontWeight: 500 }}>
            {nazwa}
          </h1>
          <div className="flex flex-wrap items-center gap-2.5 text-[15px] text-verris-body">
            {p ? (
              <Pigulka ton={p.stan === "crit" ? "crit" : p.poza || p.stan === "warn" ? "warn" : "ok"}>
                {STATUS[p.status] ?? p.status} · {p.poza ?? (p.stan === "crit" ? "brak sygnału" : p.stan === "warn" ? "wysokie obciążenie CPU" : "przyjmuje konta")}
              </Pigulka>
            ) : (
              <Pigulka ton="muted">{STATUS[server.status] ?? server.status}</Pigulka>
            )}
            {p ? (
              <span className="text-muted-foreground">
                {[
                  p.wersje.cloudlinux ? `CloudLinux ${p.wersje.cloudlinux}` : "CloudLinux – brak raportu",
                  p.wersje.directadmin ? `DirectAdmin ${p.wersje.directadmin}` : null,
                  `manifest ${p.wersje.manifest ?? "–"}${p.wersje.manifest && p.wersje.manifest !== p.manifestFloty ? ` (flota: ${p.manifestFloty})` : ""}`,
                  `sygnał ${p.sygnal}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            ) : null}
          </div>
        </div>
        <div id="dostep" className="ml-auto flex scroll-mt-4 flex-wrap items-center gap-2.5">
          {isPending && !bootstrapTrwa && <ApproveServerButton serverId={server.id} />}
          <DaSsoButton
            serverId={server.id}
            // Weryfikacja 11.10 — IP: verris-node.sh na control-plane i tunel przez CP celują w węzeł po adresie.
            sshHost={server.ipAddress ?? server.hostname ?? null}
            daGotowe={Boolean(server.daHost)}
            srodek={
              dziala ? (
                <span className="inline-flex items-center gap-1">
                  <NoweKontaButton serverId={server.id} przyjmuje={server.acceptsNewAccounts} />
                  <Pomoc id="nowe-konta" />
                </span>
              ) : null
            }
          />
        </div>
      </div>

      {z ? (
        <RzadKpi etykieta="Zasoby węzła">
          <Kpi
            etykieta="CPU realne"
            wartosc={z.cpu.proc ?? "–"}
            jednostka={z.cpu.rdzenie ? `% z ${z.cpu.rdzenie} ${plForm(z.cpu.rdzenie, "rdzenia", "rdzeni", "rdzeni")}` : "% – brak liczby rdzeni"}
            opis={z.cpu.proc == null ? (z.konta.razem === 0 ? "brak kont – zużycie (LVE) pojawi się po pierwszym koncie" : "brak próbek z ostatnich 10 min") : `sprzedane ${z.cpu.sprzedane?.toLocaleString("pl-PL") ?? "–"}× · limit ${z.cpu.limit.toLocaleString("pl-PL")}×`}
          >
            <Pasek proc={z.cpu.proc ?? 0} ton={(z.cpu.proc ?? 0) >= 60 ? "warn" : "ok"} />
          </Kpi>
          <Kpi
            etykieta="RAM"
            wartosc={rozmiar(z.ram.uzyteMb, jednostkaDla(z.ram.razemMb))}
            jednostka={`/ ${rozmiar(z.ram.razemMb)} ${jednostkaDla(z.ram.razemMb)}`}
            opis={`rezerwa na autoskalowanie ${z.ram.rezerwaProc}%`}
          >
            <Pasek proc={proc(z.ram.uzyteMb, z.ram.razemMb)} />
          </Kpi>
          <Kpi
            etykieta="Dysk"
            wartosc={rozmiar(z.dysk.uzyteMb, jednostkaDla(z.dysk.razemMb))}
            jednostka={`/ ${rozmiar(z.dysk.razemMb)} ${jednostkaDla(z.dysk.razemMb)}`}
            opis={`przydzielone kontom ${rozmiar(z.dysk.przydzieloneMb)} ${jednostkaDla(z.dysk.przydzieloneMb)}`}
          >
            <Pasek proc={proc(z.dysk.uzyteMb, z.dysk.razemMb)} />
          </Kpi>
          <Kpi
            etykieta="Konta"
            wartosc={z.konta.razem}
            jednostka={z.konta.limit ? `/ ${z.konta.limit}` : "bez limitu"}
            opis={`${z.konta.autoskalowane} z autoskalowaniem teraz`}
          >
            <Pasek proc={z.konta.limit ? proc(z.konta.razem, z.konta.limit) : 0} />
          </Kpi>
        </RzadKpi>
      ) : (
        <NieWczytano co="zasobów węzła" />
      )}

      <Zakladki
        etykieta="Sekcje węzła"
        pozycje={[
          { nazwa: "Przegląd", href: baza, on: sekcja === "przeglad" },
          { nazwa: `Konta (${server._count?.accounts ?? 0})`, href: `${baza}?sekcja=konta`, on: sekcja === "konta" },
          { nazwa: "Audyt i naprawa", href: `${baza}?sekcja=audyt`, on: sekcja === "audyt", licznik: p?.doNaprawy },
          { nazwa: "Zadania", href: `${baza}?sekcja=zadania`, on: sekcja === "zadania" },
          { nazwa: "Usługi i logi", href: `${baza}?sekcja=uslugi`, on: sekcja === "uslugi" },
          { nazwa: "Poczta", href: `${baza}?sekcja=poczta`, on: sekcja === "poczta" },
          { nazwa: "Bezpieczeństwo", href: `${baza}?sekcja=bezpieczenstwo`, on: sekcja === "bezpieczenstwo" },
          { nazwa: "Aktualizacje", href: `${baza}?sekcja=aktualizacje`, on: sekcja === "aktualizacje" },
          { nazwa: "Konfiguracja", href: `${baza}?sekcja=konfiguracja`, on: sekcja === "konfiguracja" },
          { nazwa: "Wycofanie węzła", href: `${baza}?sekcja=wycofanie`, on: sekcja === "wycofanie" },
        ]}
      />

      {sekcja === "przeglad" ? (
        <>
          {(canBootstrap || bootstrapTrwa) && (
            <section id="bootstrap" className="flex flex-col gap-3">
              {canBootstrap ? <BootstrapScriptPanel serverId={server.id} /> : null}
              <h2 className="font-display text-lg font-bold">Instalacja węzła (bootstrap v2)</h2>
              <p className="text-xs text-muted-foreground">
                Ten sam krok co „Instalacja” w{" "}
                <Link href={`/nodes/wizard?server=${server.id}&step=bootstrap`} className="underline">
                  kreatorze węzła
                </Link>{" "}
                – kreator prowadzi dalej przez akceptację, backup offsite, Onboard LIVE i profil hostingowy.
              </p>
              <NodeBootstrapProgress serverId={server.id} />
            </section>
          )}
          <DzialaniaWezla wezel={wezelAkcji} dostep={dostep} />
          {prognoza ? <PrognozaWezlaKarta p={prognoza} bazaHref={baza} /> : null}
          {p ? <WezelPrzeglad p={p} bazaHref={baza} /> : null}
        </>
      ) : null}

      {sekcja === "konta" ? (
        <>
          <section id="przekroczenia" className="flex scroll-mt-4 flex-col gap-2" aria-labelledby="przekroczenia-naglowek">
            <h2 id="przekroczenia-naglowek" className="flex items-center gap-2 font-display text-lg font-bold">
              Przekroczenia limitów <Pomoc id="przekroczenia-limitow" />
            </h2>
            {przekroczenia?.ok ? <PrzekroczeniaLimitow dane={przekroczenia.dane} teraz={teraz} zWezlem={false} /> : <NieWczytano co="przekroczeń limitów" />}
          </section>
          <section id="zgodnosc-kont" className="flex scroll-mt-4 flex-col gap-2" aria-labelledby="zgodnosc-kont-naglowek">
            <h2 id="zgodnosc-kont-naglowek" className="font-display text-lg font-bold">
              Zgodność kont z DirectAdmin
            </h2>
            {zgodnosc?.ok ? <ZgodnoscKontKarta dane={zgodnosc.dane} /> : <NieWczytano co="listy kont z węzła" />}
          </section>
          <NodeInsightsPanel serverId={server.id} />
        </>
      ) : null}

      {sekcja === "audyt" ? (
        dziala ? (
          <>
            <NodeAuditPanel serverId={server.id} serverName={server.name} />
            <div id="uslugi" className="scroll-mt-4">
              <WymagaUprawnienia powod={wymaga("uslugi")}>
                <NodeStackReadinessPanel serverId={server.id} serverStatus={server.status} />
              </WymagaUprawnienia>
            </div>
            <div id="sonda-da" className="scroll-mt-4">
              <WymagaUprawnienia powod={wymaga("sonda-da")}>
                <SondaDaPanel serverId={server.id} />
              </WymagaUprawnienia>
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Audyt i naprawa są dostępne, gdy węzeł jest aktywny albo w serwisie.</p>
        )
      ) : null}

      {zadania ? zadania.ok ? <NodeTasksSection rows={zadania.dane} /> : <NieWczytano co="historii zadań" /> : null}

      {/* F3.4 — usługi i logi węzła: tylko NODE_SERVICES (NOC) i ADMIN; logi mają dane wszystkich klientów węzła. */}
      {sekcja === "uslugi" ? (
        dziala ? (
          <div id="uslugi-wezla" className="scroll-mt-4 flex flex-col gap-4">
            {/* 13.10 — strażnik węzła (NODES_VIEW): zdarzenia, diagnozy, wyłącznik restartu (ADMIN). */}
            <StraznikPanel serverId={server.id} isAdmin={dostep.isAdmin} />
            {wymaga("uslugi-wezla") ? (
              <p className="text-sm text-muted-foreground" data-zablokowane={wymaga("uslugi-wezla") ?? ""}>
                {wymaga("uslugi-wezla")} – usługi i logi węzła są dla zespołu NOC.
              </p>
            ) : (
              <UslugiWezlaPanel serverId={server.id} nazwaWezla={server.name ?? server.hostname ?? server.ipAddress ?? server.id} isAdmin={dostep.isAdmin} />
            )}
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Usługi i logi są dostępne, gdy węzeł jest aktywny albo w serwisie.</p>
        )
      ) : null}

      {/* F3.1 (D4) — kolejka MTA węzła: tylko MAIL_QUEUE_NODE (NOC) i ADMIN; nagłówki wszystkich klientów węzła. */}
      {sekcja === "poczta" ? (
        dziala ? (
          wymaga("kolejka-poczty") ? (
            // Bez uprawnienia panel się nie ładuje — sam odczyt to nagłówki poczty wszystkich klientów węzła.
            <p className="text-sm text-muted-foreground" data-zablokowane={wymaga("kolejka-poczty") ?? ""}>
              {wymaga("kolejka-poczty")} – kolejka poczty węzła jest dla zespołu NOC.
            </p>
          ) : (
            <>
              <div id="kolejka-poczty" className="scroll-mt-4">
                <KolejkaWezlaPanel serverId={server.id} />
              </div>
              {/* F3.1 reszta — najwięksi nadawcy, odrzucenia i RBL IP węzła (to samo uprawnienie MAIL_QUEUE_NODE). */}
              <div id="nadawcy-poczty" className="scroll-mt-4">
                <PocztaWezlaPanel serverId={server.id} />
              </div>
            </>
          )
        ) : (
          <p className="text-sm text-muted-foreground">Kolejka poczty jest dostępna, gdy węzeł jest aktywny albo w serwisie.</p>
        )
      ) : null}

      {/* F3.2 (D5, G-11) — blokady IP (IP_BLOCKS_NODE: NOC i ADMIN) i złośliwe pliki kont węzła (ACCOUNT_DIAGNOSTICS_VIEW). */}
      {sekcja === "bezpieczenstwo" ? (
        dziala ? (
          <>
            <div id="blokady-ip" className="scroll-mt-4">
              {wymaga("blokady-ip") ? (
                // Bez uprawnienia panel się nie ładuje — lista to adresy wszystkich klientów węzła.
                <p className="text-sm text-muted-foreground" data-zablokowane={wymaga("blokady-ip") ?? ""}>
                  {wymaga("blokady-ip")} – blokady IP węzła są dla zespołu NOC; „Zablokowało mi IP” klienta jest na karcie usługi.
                </p>
              ) : (
                <BlokadyIpWezlaPanel serverId={server.id} />
              )}
            </div>
            <section id="malware-wezla" className="flex scroll-mt-4 flex-col gap-2" aria-labelledby="malware-wezla-naglowek">
              <h2 id="malware-wezla-naglowek" className="flex items-center gap-2 font-display text-lg font-bold">
                Złośliwe pliki <Pomoc id="malware-floty" />
              </h2>
              {wymaga("malware-wezla") ? (
                <p className="text-sm text-muted-foreground">{wymaga("malware-wezla")}.</p>
              ) : malware?.ok ? (
                <MalwareFlotyTabela dane={malware.dane} zWezlem={false} />
              ) : (
                <NieWczytano co="wyników skanera" />
              )}
            </section>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Bezpieczeństwo jest dostępne, gdy węzeł jest aktywny albo w serwisie.</p>
        )
      ) : null}

      {sekcja === "aktualizacje" ? (
        <>
          {dziala ? (
            <section id="onboard-live" className={`${KARTA} flex scroll-mt-4 flex-col gap-2 p-5`}>
              <h2 className="flex items-center gap-1.5 font-display text-[17px] font-bold">
                Skrypty i zabezpieczenia (Onboard LIVE) <Pomoc id="onboard-live" />
              </h2>
              <p className="text-sm text-muted-foreground">
                Wgrywa na węzeł aktualne skrypty Verris (worker migracji, guard, agent zadań), hardening i blokadę ruchu
                wychodzącego. Uruchom po deployu zmian w skryptach węzła. Nie włącza nowych kont.
              </p>
              <WymagaUprawnienia powod={wymaga("onboard-live")}>
                <OnboardLivePanel serverId={server.id} />
              </WymagaUprawnienia>
            </section>
          ) : null}
          {dziala ? (
            <section id="stos" className={`${KARTA} flex scroll-mt-4 flex-col gap-2 p-5`}>
              <h2 className="flex items-center gap-1.5 font-display text-[17px] font-bold">
                Stos serwera <Pomoc id="stos" />
              </h2>
              <p className="text-sm text-muted-foreground">DirectAdmin, CloudLinux i LiteSpeed do najnowszych stabilnych wersji.</p>
              <WymagaUprawnienia powod={wymaga("stos")}>
                <AktualizujWezelButton serverId={server.id} />
              </WymagaUprawnienia>
              {p ? <OstatniaAktualizacja a={p.aktualizacja ?? null} zadaniaHref={`/nodes/${server.id}?sekcja=zadania`} /> : null}
            </section>
          ) : null}
          {dziala ? (
            <div id="baza-danych" className="scroll-mt-4">
              <WymagaUprawnienia powod={wymaga("baza-danych")}>
                <DbUpgradePanel
                  serverId={server.id}
                  dbEngine={server.dbEngine}
                  dbVersion={server.dbVersion}
                  targetDbVersion={server.targetDbVersion}
                  dbUpgradeRequestedAt={server.dbUpgradeRequestedAt}
                />
              </WymagaUprawnienia>
            </div>
          ) : null}
          <div id="profil" className="scroll-mt-4">
            <WymagaUprawnienia powod={wymaga("profil")}>
              <HostingProfilePanel serverId={server.id} serverStatus={server.status} />
            </WymagaUprawnienia>
          </div>
          {dziala ? (
            // Paczka 137 — serwer WWW węzła (Apache tymczasowo, bez licencji LiteSpeed); tylko ADMIN.
            <div id="serwer-www" className="scroll-mt-4">
              <WymagaUprawnienia powod={wymaga("serwer-www")}>
                <SerwerWwwPanel serverId={server.id} />
              </WymagaUprawnienia>
            </div>
          ) : null}
        </>
      ) : null}

      {sekcja === "konfiguracja" ? (
        <>
          <section className={`${KARTA} flex flex-col gap-2 p-5`} aria-label="Tożsamość węzła">
            <h2 className="font-display text-[17px] font-bold">Tożsamość węzła</h2>
            <DefRow label="ID" value={<code className="font-mono text-xs">{server.id}</code>} />
            <DefRow label="Hostname" value={server.hostname ?? "–"} />
            <DefRow label="Agent" value={server.agentVersion ?? "–"} />
            <DefRow label="Ostatni handshake" value={server.lastHandshakeAt ? new Date(server.lastHandshakeAt).toLocaleString("pl-PL") : "brak"} />
            {server.notes && <DefRow label="Notatki" value={server.notes} />}
          </section>
          {dostep.isAdmin ? <KopieOffsiteWezla serverId={server.id} /> : null}
          <div id="status" className="scroll-mt-4">
            <WymagaUprawnienia powod={wymaga("offline")}>
              <NodeStatusPanel serverId={server.id} status={server.status} />
            </WymagaUprawnienia>
          </div>
          <div id="serwis" className="scroll-mt-4">
            <WymagaUprawnienia powod={wymaga("serwis")}>
              <MaintenanceToggle
                serverId={server.id}
                status={server.status}
                maintenanceReason={server.maintenanceReason}
                maintenanceStartedAt={server.maintenanceStartedAt}
              />
            </WymagaUprawnienia>
          </div>
          {dziala ? (
            // Paczka 137 — wyciszenie węzła (bez alarmów i czerwonego statusu publicznego); tylko ADMIN.
            <div id="wyciszenie" className="scroll-mt-4">
              <WymagaUprawnienia powod={wymaga("wyciszenie")}>
                <WyciszeniePanel
                  serverId={server.id}
                  wyciszonyDo={server.wyciszonyDo ?? null}
                  wyciszeniePowod={server.wyciszeniePowod ?? null}
                  teraz={teraz}
                />
              </WymagaUprawnienia>
            </div>
          ) : null}
          {dziala && (
            <div id="pojemnosc" className="scroll-mt-4">
              <WymagaUprawnienia powod={wymaga("nowe-konta")}>
                <CapacityPolicyPanel
                  serverId={server.id}
                  acceptsNewAccounts={server.acceptsNewAccounts}
                  maxAccounts={server.maxAccounts}
                  reservedHeadroomPercent={server.reservedHeadroomPercent}
                  overcommitCpu={server.overcommitCpu}
                  overcommitRam={server.overcommitRam}
                  overcommitDisk={server.overcommitDisk}
                  accountCount={server._count?.accounts ?? 0}
                />
              </WymagaUprawnienia>
            </div>
          )}
          <div id="directadmin">
            <WymagaUprawnienia powod={wymaga("directadmin")}>
              <DirectAdminConfigForm
                serverId={server.id}
                initial={poczatkowaKonfiguracjaDa(server)}
              />
            </WymagaUprawnienia>
          </div>
          <div id="nameservers">
            <WymagaUprawnienia powod={wymaga("nameservers")}>
              <NameserversForm serverId={server.id} />
            </WymagaUprawnienia>
          </div>
          <div id="region" className="scroll-mt-4">
            <WymagaUprawnienia powod={wymaga("region")}>
              <RegionForm serverId={server.id} region={server.region ?? null} />
            </WymagaUprawnienia>
          </div>
          <div id="waf">
            <WymagaUprawnienia powod={wymaga("waf")}>
              <WafPanel serverId={server.id} />
            </WymagaUprawnienia>
          </div>
        </>
      ) : null}

      {sekcja === "wycofanie" ? (
        // 17.10 (PB-31): niedokończony węzeł (INIT / czeka na akceptację) też da się wycofać — np. przed ponowną
        // instalacją od zera; dotąd został w bazie z IP i nazwą hosta, blokując nowy węzeł.
        dziala || canBootstrap ? (
          <div className="space-y-6">
            {dziala ? (
              <WymagaUprawnienia powod={wymaga("wycofanie")}>
                <DrainPanel serverId={server.id} acceptsNewAccounts={server.acceptsNewAccounts} />
              </WymagaUprawnienia>
            ) : null}
            {/* POST admin/servers/:id/wycofaj-martwy — tylko ADMIN. */}
            <WymagaUprawnienia powod={brakUprawnienia("ADMIN", dostep)}>
              <WycofajMartwyPanel
                serverId={server.id}
                nazwa={server.name ?? server.hostname ?? server.id}
                konta={server._count?.accounts ?? 0}
                martwy={!server.lastHeartbeatAt || teraz - new Date(server.lastHeartbeatAt).getTime() >= 7 * 24 * 3600_000}
              />
            </WymagaUprawnienia>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Wycofanie jest dostępne dla węzła aktywnego, w serwisie albo niedokończonego (instalacja, czeka na akceptację).</p>
        )
      ) : null}
    </div>
  );
}

function DefRow({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-sm border-b border-white/5 pb-2 last:border-0 last:pb-0">
      <span className="text-muted-foreground">{label}</span>
      <span className="text-right text-white truncate min-w-0">{value}</span>
    </div>
  );
}


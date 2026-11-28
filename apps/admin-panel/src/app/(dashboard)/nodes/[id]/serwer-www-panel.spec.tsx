/**
 * @jest-environment jsdom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

jest.mock("./serwer-www-actions", () => ({
  stanSerwerWwwAction: jest.fn().mockResolvedValue({ ok: true, stan: { serwerWww: null, efektywny: "litespeed", manifest: "litespeed" } }),
  ustawSerwerWwwAction: jest.fn().mockResolvedValue({ ok: true, stan: { serwerWww: "apache", efektywny: "apache", manifest: "litespeed", profil: { id: "t1" } } }),
}));

import { ustawSerwerWwwAction } from "./serwer-www-actions";
import { SerwerWwwPanel } from "./serwer-www-panel";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const przycisk = (tekst: string) => [...document.querySelectorAll("button")].find((b) => b.textContent?.includes(tekst))!;
const radio = (tekst: string) =>
  [...document.querySelectorAll("label")].find((l) => l.textContent?.includes(tekst))!.querySelector<HTMLInputElement>('input[type="radio"]')!;

/** Paczka 137 — przełączenie serwera WWW przebudowuje węzeł: okno ze skutkami, dopiero potem zapis. */
describe("Serwer WWW węzła – przełącznik z potwierdzeniem", () => {
  let root: Root;
  let el: HTMLElement;
  beforeEach(async () => {
    el = document.createElement("div");
    document.body.appendChild(el);
    root = createRoot(el);
    await act(async () => root.render(<SerwerWwwPanel serverId="w1" />));
  });
  afterEach(() => {
    act(() => root.unmount());
    el.remove();
  });

  it("stan z API; bez zmiany wyboru przycisk wyłączony; Anuluj nie zapisuje; potwierdzenie zapisuje Apache z profilem", async () => {
    expect(el.textContent).toContain("z manifestu floty");
    expect(radio("Z manifestu floty").checked).toBe(true);
    expect(przycisk("Zmień serwer WWW").disabled).toBe(true);

    await act(async () => radio("Apache – tymczasowo").click());
    await act(async () => przycisk("Zmień serwer WWW").click());
    const okno = document.querySelector('[role="alertdialog"]')!;
    expect(okno.textContent).toContain("Zmienić serwer WWW węzła?");
    expect(okno.textContent).toContain("wyłączy LiteSpeed i włączy httpd");
    await act(async () => przycisk("Anuluj").click());
    expect(ustawSerwerWwwAction).not.toHaveBeenCalled();

    await act(async () => przycisk("Zmień serwer WWW").click());
    await act(async () => document.querySelector<HTMLFormElement>('[role="alertdialog"]')!.requestSubmit());
    expect(ustawSerwerWwwAction).toHaveBeenCalledWith("w1", "apache", true);
    expect(el.textContent).toContain("Profil hostingu z przebudową jest w kolejce");
    expect(el.textContent).toContain("Apache (tymczasowo)");
  });
});

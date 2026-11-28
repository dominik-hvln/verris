/**
 * @jest-environment jsdom
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

const ustaw = jest.fn();
jest.mock("./wyciszenie-actions", () => ({ ustawWyciszenieAction: (...a: unknown[]) => ustaw(...a) }));

import { WyciszeniePanel, domyslnyKoniec } from "./wyciszenie-panel";

/** Paczka 137 — wyciszenie węzła z karty: powód wymagany, ostrzeżenie o opłaconych usługach, wyłączenie. */
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const TERAZ = new Date("2026-11-29T12:00:00Z").getTime();
let root: Root;
let k: HTMLElement;
async function renderuj(wyciszonyDo: string | null, powod: string | null = null) {
  k = document.createElement("div");
  document.body.appendChild(k);
  root = createRoot(k);
  await act(async () => root.render(<WyciszeniePanel serverId="w1" wyciszonyDo={wyciszonyDo} wyciszeniePowod={powod} teraz={TERAZ} />));
}
const przycisk = (t: string) => [...k.querySelectorAll("button")].find((b) => b.textContent?.includes(t))!;
const wpisz = async (el: HTMLTextAreaElement, v: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(el, v);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
afterEach(async () => {
  await act(async () => root.unmount());
  k.remove();
  ustaw.mockReset();
});

describe("WyciszeniePanel", () => {
  it("bez powodu nie wysyła; z powodem – data końca i powód do API, ostrzeżenie o opłaconych usługach", async () => {
    ustaw.mockResolvedValue({ ok: true, stan: { wyciszonyDo: "x", wyciszeniePowod: "beta", kontaPlacace: 2 } });
    await renderuj(null);
    await act(async () => przycisk("Wycisz węzeł").click());
    expect(ustaw).not.toHaveBeenCalled();
    expect(k.textContent).toContain("Podaj powód");
    await wpisz(k.querySelector("textarea")!, "węzeł testowy bez licencji");
    await act(async () => przycisk("Wycisz węzeł").click());
    expect(ustaw).toHaveBeenCalledWith("w1", new Date(domyslnyKoniec(TERAZ)).toISOString(), "węzeł testowy bez licencji");
    expect(k.textContent).toContain("Na węźle są opłacone usługi (2)");
  });

  it("aktywne wyciszenie: data i powód, przycisk wyłączenia wysyła null", async () => {
    ustaw.mockResolvedValue({ ok: true, stan: { wyciszonyDo: null, wyciszeniePowod: null, kontaPlacace: 0 } });
    await renderuj("2026-12-01T12:00:00Z", "beta");
    expect(k.textContent).toContain("Wyciszony do");
    expect(k.textContent).toContain("beta");
    await act(async () => przycisk("Wyłącz wyciszenie").click());
    expect(ustaw).toHaveBeenCalledWith("w1", null);
  });

  it("wyciszenie, które minęło, pokazuje formularz", async () => {
    await renderuj("2026-11-01T12:00:00Z", "stare");
    expect(przycisk("Wycisz węzeł")).toBeTruthy();
  });
});

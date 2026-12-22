// One report per visit, without saying who: was the 3D picture shown, and how soon could the page be used. Sent only
// while the page gives an address for it (RFB_SIDEMAALING_ENABLED), and never for somebody who has asked not to be
// followed. `picture()` is what became of the picture so far.
const WAIT_MS = 20_000; // long enough for a slow phone to have given up the 3D picture
const LIMITS = [1, 2, 3, 5, 10];

export function report(address, page, picture) {
  // Drawn ahead of the visit, which may never come: wait for it.
  if (document.prerendering) { document.addEventListener("prerenderingchange", () => report(address, page, picture), { once: true }); return; }
  if (!address || navigator.globalPrivacyControl || navigator.doNotTrack === "1") return;
  if (document.visibilityState === "hidden") return; // opened behind another tab: it waits, and the time says nothing
  const began = performance.getEntriesByType("navigation")[0]?.activationStart ?? 0;
  const seconds = (performance.now() - began) / 1000;
  const ready = String(LIMITS.find((limit) => seconds <= limit) ?? "over");
  let sent = false;
  const send = () => {
    if (sent) return;
    sent = true;
    const names = { feil: "error" };
    const shown = picture();
    navigator.sendBeacon?.(address, new Blob([JSON.stringify({ page, picture: names[shown] ?? shown ?? "waiting", ready })], { type: "application/json" }));
  };
  setTimeout(send, WAIT_MS);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") send(); });
  addEventListener("pagehide", send); // older Safari leaves a page without the event above
}

// A producer's profile: the name on the beam, and the request to those who take visits.
// Without this script the form posts to /kategori/gardssalg/book/<slug> by itself.
import { $, bank, fyll, klipp, retning, side, skilter, vises } from "./felles.js";

document.documentElement.classList.add("js");
const O = side.ord;
skilter($("#skilt"));

/* ---------- the door goes up ---------- */
// <html class="lukket"> is set in the page's head, and goes by itself if this script or the clip does not come.
const root = document.documentElement.classList;
const door = $(".lerret video");
const src = klipp(`navnedor-${retning()}`);
try { sessionStorage.removeItem("bp-dor"); } catch { /* nothing was left there */ }
if (root.contains("lukket") && src) {
  door.src = src;
  door.onended = () => door.classList.remove("paa"); // the picture under it is the same, and follows when the phone is turned
  vises(door).then(() => {
    if (!root.contains("lukket")) return; // it took too long, and the door stands open already
    door.classList.add("paa");
    setTimeout(() => root.remove("lukket"), 400); // under the clip
  }).catch(() => root.remove("lukket"));
} else root.remove("lukket");

const form = $("#skjema");
if (form) {
  const say = $("#svar");
  const button = $("button", form);
  let askedOutside = ""; // the hour the guest has been told is outside the opening hours
  form.onsubmit = async (e) => {
    e.preventDefault();
    const f = new FormData(form);
    const text = (name) => String(f.get(name) || "").trim();
    const slot = text("slot_at");
    const body = {
      provider_id: text("provider_id"), slot_at: slot, party_size: Number(text("party_size")), guest_name: text("guest_name"),
      guest_email: text("guest_email"), lang: text("lang"),
      ...(text("guest_phone") && { guest_phone: text("guest_phone") }),
      ...(text("notes") && { notes: text("notes") }),
      ...(askedOutside === slot && { confirm_outside_hours: true }),
    };
    button.disabled = true;
    say.textContent = O.sender;
    try {
      const r = await fetch("/api/opplevelser/book", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const a = await r.json().catch(() => ({}));
      if (r.ok && a.success && a.booking_ref) {
        bank();
        location.href = side.bekreft + encodeURIComponent(a.booking_ref) + (a.guest_token ? `?${side.nokkel}=${encodeURIComponent(a.guest_token)}` : "");
        return;
      }
      if (a.outside_hours) {
        askedOutside = slot;
        say.textContent = a.opening_hours_text ? fyll(O.utenforTider, { tider: a.opening_hours_text }) : O.utenfor;
      } else {
        say.textContent = ((a.paused || a.cap_reached) && a.message) || (r.status === 400 && !a.details && a.error) || (r.status === 429 || r.status >= 500 ? O.nettverk : O.feil);
      }
    } catch {
      say.textContent = O.nettverk;
    }
    button.disabled = false;
  };
}

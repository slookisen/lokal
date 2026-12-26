// Which door is going up, and when the profile behind it is asked for. The last choice wins, and no
// click is lost. Nothing of the page is in here, so that it can be tested (opplevagent-bankpaa.test.ts).
export const UP = 640; // how long the door is seen before the profile is asked for
export const GIVE_UP = 8000; // the profile did not come: the door can be opened again
export const BACK = 600; // after Back, the door that stands open closes in a moment

/** opne and lukk change the picture of a door, ga asks for its profile. */
export function dorvakt({ opne, lukk, ga }) {
  let door = null;
  let asked = false;
  let goIn = 0;
  let giveUp = 0;
  const slutt = () => {
    clearTimeout(goIn);
    clearTimeout(giveUp);
    const old = door;
    door = null;
    asked = false;
    if (old) lukk(old);
  };
  return {
    apen: () => door,
    /** A click on a door. If the profile behind another one is on its way, this one goes ahead of it at once. */
    trykk(a) {
      if (a === door) return;
      const wait = asked ? 0 : UP;
      slutt();
      door = a;
      goIn = setTimeout(() => {
        asked = true;
        ga(a);
      }, wait);
      giveUp = setTimeout(slutt, GIVE_UP);
      opne(a);
    },
    /** Something else was chosen. A link takes over by itself; the rest comes too late once the profile is asked for. */
    avbryt(link = false) {
      if (door && (link || !asked)) slutt();
    },
    /** The page is left. */
    borte() {
      clearTimeout(goIn);
      clearTimeout(giveUp);
    },
    /** The browser had kept the page, and shows it again: every door can be opened at once. */
    tilbake() {
      const old = door;
      door = null;
      asked = false;
      if (old) setTimeout(() => old !== door && lukk(old), BACK);
    },
  };
}

// Only for the pages under the front page: what one reads there may stand under something that grows with the map.
/** Makes a change that gives some part of the page another height, and what is being read stays where it is. Safari does not see to that itself. */
export function keepingPlace(change) {
  const read = document.elementFromPoint(innerWidth / 2, innerHeight / 2);
  const before = read?.getBoundingClientRect().top;
  change();
  const moved = read?.isConnected ? read.getBoundingClientRect().top - before : 0;
  if (Math.abs(moved) > 1) scrollBy({ top: moved, behavior: "instant" });
}

// The card an AI assistant is given (GET …/ai-sjekk) is plain text with a few marks. This reads the marks, so the page
// can show the same words as headings and lists. Nothing is left out but the line drawn above the last note.

const MARKS = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|\*\*([^*]+)\*\*/g;

/**
 * What the page says when there is no card. 404: AI assistants get none for this profile, so trying again would not help.
 * Anything else (the hourly limit, an error) may pass. `name` is missing on a page left before this was built.
 */
export const noCardText = (texts, status, name) =>
  status === 404 && name ? texts.noCard.replace("{navn}", () => name) : texts.cardFailed;

/** «a [b](https://c) **d**» as [{ text: "a " }, { text: "b", href: "https://c" }, …]. */
export function readLine(line) {
  const parts = [];
  let from = 0;
  for (const found of line.matchAll(MARKS)) {
    if (found.index > from) parts.push({ text: line.slice(from, found.index) });
    parts.push(found[2] ? { text: found[1], href: found[2] } : { text: found[3], strong: true });
    from = found.index + found[0].length;
  }
  if (from < line.length) parts.push({ text: line.slice(from) });
  return parts;
}

/** The card's lines as [{ kind: "title" | "heading" | "item" | "note" | "text", parts }]. */
export function readCard(text) {
  const lines = [];
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!line || /^-{3,}$/.test(line)) continue;
    const mark = /^(#{1,4}|[-•*])\s+(.*)$/.exec(line);
    const note = /^_(.+)_$/.exec(line);
    if (note) lines.push({ kind: "note", parts: readLine(note[1]) });
    else if (!mark) lines.push({ kind: "text", parts: readLine(line) });
    else lines.push({ kind: mark[1] === "#" ? "title" : mark[1][0] === "#" ? "heading" : "item", parts: readLine(mark[2]) });
  }
  return lines;
}

// The film on the two new pages. The page works without this file: the browser's own player stands there, with its own
// buttons. This puts one large play button on the still picture instead, and the player comes once the film is started.
// Nothing of the film is fetched before that. It holds no words: the button's name is the section's heading.
const SVG = "http://www.w3.org/2000/svg";
const shape = (tag, attributes, ...within) => {
  const element = document.createElementNS(SVG, tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, value);
  element.append(...within);
  return element;
};

export function setUpFilm(box = document.querySelector("#v3-lerret")) {
  const video = box?.querySelector("video");
  if (!video) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "v3-spill";
  button.setAttribute("aria-labelledby", video.getAttribute("aria-labelledby"));
  button.append(shape("svg", { viewBox: "0 0 96 96", "aria-hidden": "true" },
    shape("circle", { cx: 48, cy: 48, r: 47, fill: "#f6f3ea" }),
    shape("path", { d: "M39 31.500v33a2.500 2.500 0 0 0 3.800 2.100l26-16.500a2.500 2.500 0 0 0 0-4.200l-26-16.500a2.500 2.500 0 0 0-3.800 2.100z", fill: "#1a3d0a" })));
  // Until it is started the player is out of sight: some browsers draw its first, black picture over the still one.
  const waiting = (yes) => { button.hidden = !yes; video.controls = !yes; video.className = yes ? "v3-venter" : "v3-gar"; };
  // The focus moves with the picture, so the space bar pauses the film. Safari would draw its ring for that after a tap too.
  let keys = false;
  button.addEventListener("click", (event) => {
    keys = event.detail === 0;
    box.classList.add("v3-apnet"); // on a phone the picture waits in the wide shape, and the upright film opens from it
    waiting(false);
    box.scrollIntoView({ block: "nearest" }); // it has grown downwards
    video.play().catch(() => { /* the player's own buttons are there, and it tells what is wrong */ });
    video.focus({ focusVisible: keys });
  });
  // The film ends in the dark: the still picture and the button come back.
  video.addEventListener("ended", async () => {
    const here = box.contains(document.activeElement);
    if (document.fullscreenElement === video) await document.exitFullscreen().catch(() => {});
    else if (video.webkitDisplayingFullscreen) video.webkitExitFullscreen(); // an iPhone's own full screen
    waiting(true);
    video.load();
    if (here) button.focus({ focusVisible: keys });
  });
  waiting(true);
  box.append(button);
}

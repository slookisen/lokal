/**
 * The way from agentplatform.no into the three services, as one movement over two sites.
 *
 * A browser has no transition between two origins, so both sides draw the same thing at the moment of the change: the
 * picture of the service, out of focus, with the service's mark in the middle (the veil). agentplatform.no flies to the
 * service, lets the picture go out of focus and follows the link (src/kart3d/paraply.js). The service's front page
 * starts under the very same veil, which clears.
 *
 * The three front pages know nothing about this: paraplyArrival() adds the veil to the answer, and only for a visit
 * from agentplatform.no (utm_source in the link). A front page can therefore be rebuilt freely; the way in still works.
 * To change how a service is met, change its veil here. The pictures are its shot in src/kart3d/paraply-bilder.js,
 * blurred and a few pixels wide (rfb: that page's own first picture).
 *
 * Without JavaScript, with reduced motion or in a new tab the link is a plain link, and there is no veil: the veil is
 * shown only with ARRIVAL_HASH in the address, which only the flight adds. The script takes it out again at once.
 */
import type { NextFunction, Request, Response } from "express";
import { catalogVerticalForHost, type CatalogVertical } from "./honest-count";
import { SERVICE_MARKS } from "./paraply-merker";

export const UMBRELLA_UTM_SOURCE = "agentplatform.no";
export const ARRIVAL_HASH = "#fra-agentplatform";
/** How long the picture takes to go out of focus, and to clear on the other side. */
export const VEIL_IN_MS = 420;
const VEIL_OUT_MS = 900;
/** The same rule as the pictures of the pages (TALL in routes/rfb-nye-forsider-grunn.ts). */
const TALL = "(max-aspect-ratio:4/5)";

/** `color` before the picture is drawn; the pictures are WebP. */
const VEILS: Record<CatalogVertical, { color: string; wide: string; tall: string }> = {
  rfb: {
    color: "#8a746c",
    wide: "UklGRkQBAABXRUJQVlA4IDgBAABQCACdASooABcAPhUGgkEhBgKqBABRLKATplCPVvT/MEq79Z2HEoPYn4pxZ7EuA0zoEjz6kttJkSn+cYh2w/LqSA8UUCmACuqrdOAA/v+q7GmKnmOgK/uP63EUvmZbS9VTItEdQ20Q3e6+jjNCSwqLn+wHwJUHgBVSi5jOe/94oitepmF3t2YsL5pn5Lqj7wmrZ7o86KYRWrvWZJnIvas0kt2hwGTaxjfG6RCkf3qKDIIgT9nCribj9OdADxYCpNv6TAqT9HK/ssC2FX9Uun4vzxizAN9Unr2hreaWfweVssC2//csBsqIDuuvpAgSDNNUgBOrdieTt5Ue59qRnvJJ7x8es/aBsumPq0YHwo5vhV/Pxu8khfFdTB5CF0LG3QwCxBuhUb8qiOh3K6O8CD/khEqojhxHAAA=",
    tall: "UklGRh4BAABXRUJQVlA4IBIBAADwBwCdASoUACwAPhEGgkChBqt/gAQAQSygE6ZY3z/QZ0C3v6pdsBzwAEUzJBIB+J0XFnj+W8XVNkPEfrPViG7kTn7Ul2NMpwAA/v+z26rWIn/t2taDPf2H6tMgsdO0Mns/8Niq6+u3qAOq8Uy2k7M5/Pz8fOaXJOPKg+9Vq0FwIZyS7dyOEa36RU/aPaf68Cbyvm0JSN9tN6tzMsD3XKgvR267njbEOCDQWUfNM0qqKQZj+GIGIjP7wacAoGTzNLPjLXGF5FippaysCZvF6hKT/c7FJDpZQOsetOePp7VrSxxlQYrSiuLwUPyZKKAMl7Ut995B83UR6RxhWUfvitr2+U4PH7o33x/7g4b/MxREauwA",
  },
  experiences: {
    color: "#1f4347",
    wide: "UklGRhIBAABXRUJQVlA4IAYBAACQBwCdASooABcAPhUGgkEhBqqABABRKAJ0yhHA3uH45ewJU1cAAHkS+aoc/Vaug8MFgZkfEgGgMqg15i7m8fCWsMxqHAAA/v/+dl+9SNP4c3Fq8PEeuTT1uwX7gjRfmD38hrsepiqonv0xAwFQTjrt+v/P6fyoZKIn5nbPNeHmmh/iv/4t4/q5/iSdYbP4vOt5TwDD65JMQR1wefC3BOX55om7DgJBt41mX9+kfG/wgqnbbHawOOaAkej2nwaQSqRj6iT7CzNNRgehjsN16UJJ+O7+Qa/Pu1NUkcqFW9T52gwOpyPBIKuAnDUj4L8RQ8zUDQtojf84urWntOLYE4i23+tBf4AA",
    tall: "UklGRjQBAABXRUJQVlA4ICgBAADwBwCdASoUACwAPhUIg0EhBK2ZBABRLGAWI9hHlfXPxyu67gNuC3lQC2Qe4Y39bBNlTRrXNIMZoD8gtm3Kw/0PcL0jww5y8mAA/v+L69h/f4PL7s/59ETmEsPsO4m/DnbugaFkkn8Yn46ICsRP/5kOdqD+mkCuv/y+H/BL3f8X9IR+ucT+RTv9UH/CG6NmfmXzO665lDqAJZjkcExuwK9HttsB2yJp8T1RI2Z5W9Uv4i0IRS5m5o5VemFx1qFPh32rZGfx3e8BZ7qU+dHjArVVMxaR3t4McRsyLLOnS50n6wd25ecueiafwSnlxthjbPoc0IqjOOUZkfh6/Z7af9SdnhA76XCmeOmVwCcBIxrkMl0GvcvwR4u3pewN3kBKqfR5VryRQAAAAA==",
  },
  dental: {
    color: "#2c5f6c",
    wide: "UklGRhoBAABXRUJQVlA4IA4BAAAQCACdASooABcAPhUGgkEhBqqABABRLGATpmHHa/VeMh5MdEuvRrVJhHdQP4yisycTmgrgf/VV3BytPCB851v3/DBRgtAo997gAP77nFl9vCJ5bAQTClcCvTm7eQMD/7QPV1TMYqFRqgN52+3Uf/W+LI+QNCrNcuR//NTfr9/nUvuu5+Yz78fFovbcrjJZmhrsrJIGn17sGsGoEY76B10jy8+CFgTIGYR2G65NDYnTFyhyB09F8FbY0jK8JIEs+SDXqf/Y96uzeRnL5DvbZwjGeznTDLviXDPMUau6jyr0u4/a+DTZ0jZ0AJZ0dp8fui9XtnyPPjS+dW/ifOH9GIrNOeGE2mhnPrkxABWDwAA=",
    tall: "UklGRjgBAABXRUJQVlA4ICwBAAAwCACdASoUACwAPhUIg0EhBVcBQAQAUSxgFiPhx8b2v8Jebipk70GUUluB4xrNf7oNNTTGcQpCopx0lD4rDZVzwxDn/36W7JuBAAD++p2PDeXwET1OHq+8O/IGFYzLCRpvc9WlchBvx9L/6GdkiO+59C4CJ/9/sm2HL+udP9Fp81A4WO/h+84SVVL2RJeof8VdNvnal65SiemI2mu3NKHtC8f4186pUAO0QbUGH1UoiE24D1GGnS6qQXvwouDB7cBIrdr+s7fOuoBC+m1oDFICogjgVbkKnMPpIGA2QGivgT3KxE9RwNaKErWD5TuJHiqXrHbSI1DaTIni2HgvXCQVzkJzxUF89JdXZUKIaQKSA1jT1LYY10iZ9T1dH+ZRZxK+5oX1rVk8ZClAAAA=",
  },
};

const picture = (data: string) => `url(data:image/webp;base64,${data})`;
const markOf = (service: CatalogVertical) =>
  `url("data:image/svg+xml,${encodeURIComponent(SERVICE_MARKS[service]("v").replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" ')).replace(/'/g, "%27")}")`;

/** The two layers of a veil: the picture on `back`, the mark on `front`. */
function veilCss(service: CatalogVertical, back: string, front: string): string {
  const v = VEILS[service];
  return `${back}{background:${v.color} ${picture(v.wide)} center/100% 100% no-repeat}` +
    `@media ${TALL}{${back}{background-image:${picture(v.tall)}}}` +
    `${front}{background:${markOf(service)} center/84px 84px no-repeat}`;
}

const LAYER = "content:\"\";position:fixed;inset:0;pointer-events:none";

/** For agentplatform.no's own <style>: `.ap-slor .ap-slor-<service>`, shown with `.ap-paa`. */
export function departureCss(): string {
  return `.ap-slor::before,.ap-slor::after{${LAYER};z-index:1000;opacity:0;transition:opacity ${VEIL_IN_MS}ms ease}` +
    `.ap-slor::after{transform:scale(.72);transition:opacity ${VEIL_IN_MS}ms ease,transform ${VEIL_IN_MS}ms cubic-bezier(.2,.7,.2,1)}` +
    ".ap-slor.ap-paa::before,.ap-slor.ap-paa::after{opacity:1;transform:none}" +
    (Object.keys(VEILS) as CatalogVertical[]).map((s) => veilCss(s, `.ap-slor-${s}::before`, `.ap-slor-${s}::after`)).join("");
}

/** For the service's <head>. Inline: it has to be there before the first picture of the page. */
export function arrivalHead(service: CatalogVertical): string {
  return `<style>html.ap-inn::before,html.ap-inn::after{${LAYER};z-index:2147483647;animation:ap-inn ${VEIL_OUT_MS}ms cubic-bezier(.4,0,.2,1) .1s both}` +
    `html.ap-inn::after{animation-name:ap-merke;animation-duration:${Math.round(VEIL_OUT_MS * 0.6)}ms}` +
    "@keyframes ap-inn{to{opacity:0;visibility:hidden}}@keyframes ap-merke{to{opacity:0;visibility:hidden;transform:scale(1.5)}}" +
    veilCss(service, "html.ap-inn::before", "html.ap-inn::after") +
    "@media (prefers-reduced-motion:reduce){html.ap-inn::before,html.ap-inn::after{content:none}}</style>" +
    `<script>(function(l,c){if(l.hash!=="${ARRIVAL_HASH}")return;c.add("ap-inn");history.replaceState(history.state,"",l.pathname+l.search);` +
    'var away=function(){c.remove("ap-inn")};addEventListener("animationend",function(e){if(e.animationName==="ap-inn")away()});' +
    // A page that turns off animations must not stay under the veil.
    'addEventListener("DOMContentLoaded",function(){setTimeout(away,2500)})})(location,document.documentElement.classList)</script>';
}

/** index.ts mounts it before the routers of the three services. Everything but their front page passes untouched. */
export function paraplyArrival(req: Request, res: Response, next: NextFunction): void {
  if (req.method !== "GET" || (req.path !== "/" && req.path !== "/en") || req.query.utm_source !== UMBRELLA_UTM_SOURCE) return next();
  const send = res.send;
  res.send = function (body?: unknown) {
    const html = typeof body === "string" && res.statusCode === 200 && /html/.test(String(res.getHeader("Content-Type") ?? "html"));
    const at = html ? (body as string).indexOf("</head>") : -1;
    return send.call(this, at < 0 ? body : (body as string).slice(0, at) + arrivalHead(catalogVerticalForHost(req.hostname)) + (body as string).slice(at));
  };
  next();
}

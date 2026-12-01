import type { WelcomeScreen } from "@/types";

const BLUE = "#1f5fbf";
const ORANGE = "#e06a00";
const RED = "#d62f2f";

const STYLE_ID = "welcome-screen-styles";
const START_LABEL = "Rundgang starten";

const CSS = `
.ws-root{
  position:fixed;inset:0;z-index:20;
  display:flex;flex-direction:column;
  background:#f2f5fa;color:#1a1f29;
  font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  overflow-y:auto;
}

/* App-Leiste */
.ws-bar{
  flex:none;background:${BLUE};color:#fff;
  padding:max(14px,env(safe-area-inset-top)) 20px 14px;
  text-align:center;font-weight:700;font-size:17px;letter-spacing:.02em;
}
.ws-stripe{flex:none;height:5px;display:flex}
.ws-stripe i{flex:1}
.ws-stripe i:nth-child(1){background:${ORANGE}}
.ws-stripe i:nth-child(2){background:${BLUE}}
.ws-stripe i:nth-child(3){background:${RED}}

/* Inhalt, zentriert */
.ws-main{
  flex:1;display:flex;padding:20px 16px;box-sizing:border-box;
}
.ws-card{
  margin:auto;width:100%;max-width:420px;box-sizing:border-box;
  background:#fff;border-radius:16px;padding:28px 24px;
  box-shadow:0 2px 12px rgba(20,40,80,.12);text-align:center;
}
.ws-card h1{margin:0 0 12px;font-size:24px;line-height:1.25;color:${BLUE}}
.ws-card p{margin:0 0 14px;color:#3d4655}

.ws-logo{
  display:block;width:auto;height:auto;
  max-width:200px;max-height:72px;margin:0 auto 18px;
}
.ws-logo[hidden]{display:none}

/* So funktioniert's: einfache nummerierte Liste */
.ws-steps{margin:4px 0 16px;padding:0 0 0 22px;text-align:left;color:#3d4655}
.ws-steps li{padding-left:4px;margin-bottom:6px}
.ws-steps li::marker{color:${BLUE};font-weight:700}

.ws-privacy{font-size:13px;color:#6b7482}
.ws-note{
  padding:10px 12px;text-align:left;font-size:14px;
  background:#eef4fd;color:#1d3f75;border-left:3px solid ${BLUE};border-radius:4px;
}
.ws-note[hidden]{display:none}
.ws-slot{display:flex;justify-content:center;margin-top:8px}

/* !important, weil three.js' ARButton seine Position asynchron per Inline-Style setzt */
.ws-start{
  position:static !important;left:auto !important;right:auto !important;
  top:auto !important;bottom:auto !important;transform:none !important;
  width:100% !important;max-width:320px;margin:0 !important;
  padding:16px 24px !important;box-sizing:border-box;
  font:700 17px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif !important;
  color:#fff !important;background:${BLUE} !important;opacity:1 !important;
  border:none !important;border-radius:12px !important;
  cursor:pointer;pointer-events:auto !important;
}
.ws-start:active{background:#194d99 !important}
`;

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * Willkommensscreen vor dem Rundgang (Vollbild-App-Screen): stellt Guide Nathan
 * vor, erklärt kurz die Bedienung und enthält den Start-Button
 * (ARButton bei WebXR auf Android, sonst ein eigener Button für den Kameramodus).
 */
export function createWelcomeScreen(
  options: { title?: string; logoUrl?: string; guideName?: string } = {},
): WelcomeScreen {
  injectStyles();

  const {
    title = "Entdecke die HTL Rennweg",
    logoUrl = "/htl_logo.png",
    guideName = "Nathan",
  } = options;

  // App-Leiste mit dreifarbigem Streifen
  const bar = el("div", "ws-bar", "HTL Rennweg");
  const stripe = el("div", "ws-stripe");
  stripe.append(el("i"), el("i"), el("i"));

  // Karte
  const logo = el("img", "ws-logo");
  logo.src = logoUrl;
  logo.alt = "Logo der HTL Rennweg";
  logo.onerror = () => {
    logo.hidden = true;
  };

  const h1 = el("h1", undefined, title);
  h1.id = "ws-title";

  const intro = el(
    "p",
    undefined,
    `Ein AR-Rundgang direkt im Browser, ohne Installation. An jeder Station wartet ` +
      `${guideName} auf dich und erklärt dir, was es dort zu sehen gibt.`,
  );

  const steps = el("ol", "ws-steps");
  for (const text of [
    "Richte die Kamera auf den QR-Code einer Station.",
    `Lies, was ${guideName} erzählt. Tippen bringt dich weiter.`,
    "Mit dem Pfeil-Button unten geht's zur nächsten Station.",
  ]) {
    steps.appendChild(el("li", undefined, text));
  }

  const privacy = el(
    "p",
    "ws-privacy",
    "Die Kamera wird nur für den Rundgang verwendet. Es wird nichts hochgeladen, " +
      "deine Fotos bleiben auf deinem Handy.",
  );

  // Kein WebXR: der Rundgang läuft trotzdem im Kameramodus, nur ohne Raum-Tracking
  const unsupported = el(
    "p",
    "ws-note",
    `Dein Handy unterstützt kein WebXR. Der Rundgang funktioniert trotzdem, ` +
      `${guideName} ist aber nur zu sehen, solange der QR-Code im Bild ist.`,
  );
  unsupported.hidden = true;

  const xr = (navigator as Navigator & { xr?: XRSystem }).xr;
  if (xr) {
    xr.isSessionSupported("immersive-ar")
      .then((ok) => {
        unsupported.hidden = ok;
      })
      .catch(() => {
        unsupported.hidden = false;
      });
  } else {
    unsupported.hidden = false;
  }

  // Leerer Slot; der Aufrufer hängt hier den Start-Button ein
  const startSlot = el("div", "ws-slot");

  const card = el("section", "ws-card");
  card.setAttribute("aria-labelledby", "ws-title");
  card.append(logo, h1, intro, steps, privacy, unsupported, startSlot);

  const main = el("main", "ws-main");
  main.appendChild(card);

  const root = el("div", "ws-root");
  root.append(bar, stripe, main);
  document.body.appendChild(root);

  return {
    element: root,
    show() {
      root.style.display = "flex";
    },
    hide() {
      root.style.display = "none";
    },
    mountStartButton(button: HTMLElement) {
      button.classList.add("ws-start");
      button.textContent = START_LABEL;

      // three.js' ARButton schreibt asynchron "START AR" in den Button.
      // Unser Label bleibt, Meldungen wie "AR NOT SUPPORTED" kommen trotzdem durch.
      new MutationObserver(() => {
        const t = (button.textContent ?? "").trim().toUpperCase();
        if (t === "START AR" || t === "STOP AR") button.textContent = START_LABEL;
      }).observe(button, { childList: true, characterData: true, subtree: true });

      startSlot.appendChild(button);
    },
  };
}

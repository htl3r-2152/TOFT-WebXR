import type { CompletionScreen } from "@/types";

const BLUE = "#1f5fbf";
const ORANGE = "#e06a00";
const RED = "#d62f2f";

const STYLE_ID = "completion-screen-styles";

/**
 * Ende des Rundgangs:
 *  - ein kleines Band über dem Kamerabild, sobald alle Stationen gefunden sind;
 *  - eine Vollbild-Zusammenfassung im Stil des Willkommensscreens mit den
 *    besuchten Stationen.
 *
 * Die Zusammenfassung hängt an document.body (nicht am AR-Overlay), weil sie
 * erst nach dem Ende der AR-Session angezeigt wird.
 */
export interface TourCompletionScreen extends CompletionScreen {
  /** Besuchte Stationen (in Reihenfolge) und Anzahl aller Stationen. */
  setVisited(names: string[], total: number): void;
}

export interface CompletionScreenOptions {
  logoUrl?: string;
  guideName?: string;
  /** "Rundgang beenden" getippt. Standard: Zusammenfassung sofort zeigen. */
  onFinish?: () => void;
  /** "Fertig" in der Zusammenfassung getippt (Zusammenfassung ist schon ausgeblendet). */
  onClose?: () => void;
}

const CSS = `
/* Band über dem Kamerabild, über der unteren Button-Reihe; nur der Button reagiert auf Taps */
.cs-banner{
  display:none;position:fixed;left:0;right:0;z-index:14;
  bottom:calc(max(24px,env(safe-area-inset-bottom)) + 84px);
  text-align:center;pointer-events:none;padding:0 16px;
}
.cs-pill{
  display:inline-flex;align-items:center;gap:12px;
  padding:8px 8px 8px 18px;border-radius:999px;
  background:#fff;color:#1a1f29;white-space:nowrap;
  border-bottom:3px solid ${ORANGE};
  box-shadow:0 2px 12px rgba(20,40,80,.3);
  font:600 15px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
}
.cs-finish{
  pointer-events:auto;padding:10px 18px;border:none;border-radius:999px;
  background:${BLUE};color:#fff;cursor:pointer;
  font:700 15px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
}
.cs-finish:active{background:#194d99}

/* Vollbild-Zusammenfassung */
.cs-root{
  display:none;position:fixed;inset:0;z-index:60;flex-direction:column;
  background:#f2f5fa;color:#1a1f29;overflow-y:auto;
  font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
}
.cs-bar{
  flex:none;background:${BLUE};color:#fff;
  padding:max(14px,env(safe-area-inset-top)) 20px 14px;
  text-align:center;font-weight:700;font-size:17px;letter-spacing:.02em;
}
.cs-stripe{flex:none;height:5px;display:flex}
.cs-stripe i{flex:1}
.cs-stripe i:nth-child(1){background:${ORANGE}}
.cs-stripe i:nth-child(2){background:${BLUE}}
.cs-stripe i:nth-child(3){background:${RED}}

.cs-main{flex:1;display:flex;padding:20px 16px;box-sizing:border-box}
.cs-card{
  margin:auto;width:100%;max-width:420px;box-sizing:border-box;
  background:#fff;border-radius:16px;padding:28px 24px;
  box-shadow:0 2px 12px rgba(20,40,80,.12);text-align:center;
}
.cs-logo{
  display:block;width:auto;height:auto;
  max-width:200px;max-height:64px;margin:0 auto 16px;
}
.cs-logo[hidden]{display:none}
.cs-card h2{margin:0 0 10px;font-size:24px;line-height:1.25;color:${BLUE}}
.cs-card p{margin:0 0 14px;color:#3d4655}

.cs-list{margin:4px 0 18px;padding:0 0 0 22px;text-align:left;color:#1a1f29;font-weight:600}
.cs-list li{padding-left:4px;margin-bottom:6px}
.cs-list li::marker{color:${BLUE};font-weight:700}

.cs-thanks{color:${BLUE} !important;font-weight:600}

.cs-done{
  margin:8px 0 0;width:100%;max-width:320px;padding:16px 24px;
  border:none;border-radius:12px;background:${BLUE};color:#fff;
  font:700 17px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  cursor:pointer;
}
.cs-done:active{background:#194d99}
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

export function createCompletionScreen(
  options: CompletionScreenOptions = {},
): TourCompletionScreen {
  injectStyles();

  const { logoUrl = "/htl_logo.png", guideName = "Nathan" } = options;

  let visited: string[] = [];
  let total = 0;

  // ---------------------------------------------------------------------------
  // Hinweisband (im AR-Overlay)
  // ---------------------------------------------------------------------------
  const banner = el("div", "cs-banner");
  const pill = el("div", "cs-pill");
  const finishBtn = el("button", "cs-finish", "Rundgang beenden");
  finishBtn.type = "button";
  finishBtn.addEventListener("beforexrselect", (e) => e.preventDefault());
  pill.append(el("span", undefined, "Alle gefunden!"), finishBtn);
  banner.appendChild(pill);

  // ---------------------------------------------------------------------------
  // Zusammenfassung (Vollbild, in document.body)
  // ---------------------------------------------------------------------------
  const summary = el("div", "cs-root");
  summary.setAttribute("role", "dialog");
  summary.setAttribute("aria-labelledby", "cs-title");

  const bar = el("header", "cs-bar", "HTL Rennweg");
  const stripe = el("div", "cs-stripe");
  stripe.append(el("i"), el("i"), el("i"));

  const main = el("main", "cs-main");
  const card = el("section", "cs-card");

  const logo = el("img", "cs-logo");
  logo.src = logoUrl;
  logo.alt = "Logo der HTL Rennweg";
  logo.onerror = () => {
    logo.hidden = true;
  };

  const heading = el("h2", undefined, "Rundgang geschafft!");
  heading.id = "cs-title";
  const sub = el("p");
  const list = el("ol", "cs-list");
  const thanks = el("p", "cs-thanks", "Danke für deinen Besuch an der HTL Rennweg!");

  const doneBtn = el("button", "cs-done", "Fertig");
  doneBtn.type = "button";

  card.append(logo, heading, sub, list, thanks, doneBtn);
  main.appendChild(card);
  summary.append(bar, stripe, main);
  document.body.appendChild(summary);

  const renderSummary = () => {
    sub.textContent =
      visited.length >= total
        ? `Du hast alle ${total} Stationen mit ${guideName} besucht:`
        : `Du hast ${visited.length} von ${total} Stationen mit ${guideName} besucht:`;
    list.innerHTML = "";
    for (const name of visited) list.appendChild(el("li", undefined, name));
  };

  // Der Host enthält nur das Band; die Zusammenfassung hängt an document.body
  const host = el("div");
  host.append(banner);

  const api: TourCompletionScreen = {
    element: host,
    showBanner() {
      banner.style.display = "block";
    },
    showSummary() {
      renderSummary();
      summary.style.display = "flex";
      summary.scrollTop = 0;
    },
    hideSummary() {
      summary.style.display = "none";
    },
    hideAll() {
      banner.style.display = "none";
      summary.style.display = "none";
    },
    setVisited(names: string[], count: number) {
      visited = names.slice();
      total = count;
    },
  };

  finishBtn.addEventListener("click", () => {
    if (options.onFinish) options.onFinish();
    else api.showSummary();
  });
  doneBtn.addEventListener("click", () => {
    api.hideAll();
    options.onClose?.();
  });

  return api;
}

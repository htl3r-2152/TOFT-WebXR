import type { CompletionScreen } from '@/types';

const BLUE = '#1f5fbf';
const ORANGE = '#e06a00';
const RED = '#d62f2f';

const STYLE_ID = 'completion-screen-styles';

const CSS = `
/* Hinweisband über dem Kamerabild: nur der Button reagiert auf Taps */
.cs-banner{
  display:none;position:fixed;top:64px;left:0;right:0;z-index:14;
  text-align:center;pointer-events:none;padding:0 16px;
}
.cs-pill{
  display:inline-flex;align-items:center;gap:12px;
  padding:8px 8px 8px 18px;border-radius:999px;
  background:#fff;color:#1a1f29;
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
  display:none;position:fixed;inset:0;z-index:16;flex-direction:column;
  background:#f2f5fa;color:#1a1f29;overflow-y:auto;
  font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
}
.cs-bar{
  flex:none;position:relative;background:${BLUE};color:#fff;
  padding:max(14px,env(safe-area-inset-top)) 52px 14px;
  text-align:center;font-weight:700;font-size:17px;letter-spacing:.02em;
}
.cs-close{
  position:absolute;right:10px;bottom:6px;width:40px;height:40px;
  border:none;background:transparent;color:#fff;
  font:22px system-ui,sans-serif;cursor:pointer;pointer-events:auto;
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
.cs-badge{margin:0 0 12px;line-height:0}
.cs-card h2{margin:0 0 10px;font-size:24px;line-height:1.25;color:${BLUE}}
.cs-card p{margin:0 0 14px;color:#3d4655}
.cs-card p:last-child{margin-bottom:0;color:${BLUE};font-weight:600}

.cs-done{
  margin:8px 0 0;width:100%;max-width:320px;padding:16px 24px;
  border:none;border-radius:12px;background:${BLUE};color:#fff;
  font:700 17px system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
  cursor:pointer;pointer-events:auto;
}
.cs-done:active{background:#194d99}
`;

function injectStyles(): void {
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  document.head.appendChild(style);
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Statisches Inline-SVG: Schleife in Blau/Rot, Medaille in Orange. */
function badgeSvg(): string {
  return (
    '<svg width="110" height="140" viewBox="0 0 120 150" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">' +
    `<polygon points="45,8 60,40 75,8 88,8 66,48 54,48 32,8" fill="${RED}"/>` +
    `<polygon points="32,8 45,8 60,40 54,48" fill="${BLUE}"/>` +
    `<circle cx="60" cy="86" r="42" fill="${ORANGE}"/>` +
    '<circle cx="60" cy="86" r="33" fill="#fff"/>' +
    `<polygon points="60,64 66.5,80 84,81 70.5,92 75.5,109 60,99 44.5,109 49.5,92 36,81 53.5,80" fill="${BLUE}"/>` +
    '</svg>'
  );
}

/** "A", "A und B", "A, B und C" */
function joinNames(names: string[]): string {
  if (names.length <= 1) return names.join('');
  return names.slice(0, -1).join(', ') + ' und ' + names[names.length - 1];
}

/**
 * Abschluss-UI: ein kleines Hinweisband mit „Tour beenden“-Button und eine
 * Vollbild-Zusammenfassung, die sich beim Tippen öffnet.
 *
 * Die Buttons verdrahten sich selbst: „Tour beenden“ öffnet die Zusammenfassung
 * mit den Namen aus `getVisitedNames` (erst beim Klick gelesen, also immer
 * aktuell), „Schließen“ blendet sie wieder aus.
 *
 * @param getVisitedNames liefert die bisher besuchten Stationen in Reihenfolge
 */
export function createCompletionScreen(
  getVisitedNames: () => string[],
  options: { logoUrl?: string } = {}
): CompletionScreen {
  injectStyles();

  const { logoUrl = '/htl-rennweg-logo.png' } = options;

  // ---------------------------------------------------------------------------
  // Hinweisband (nicht blockierend, nur der Button nimmt Taps an)
  // ---------------------------------------------------------------------------
  const banner = el('div', 'cs-banner');
  const pill = el('div', 'cs-pill');
  const finishBtn = el('button', 'cs-finish', 'Tour beenden');
  finishBtn.type = 'button';
  // Taps auf die UI dürfen keine AR-„select“-Events auslösen
  finishBtn.addEventListener('beforexrselect', (e) => e.preventDefault());
  pill.append(el('span', undefined, 'Tour abgeschlossen!'), finishBtn);
  banner.appendChild(pill);

  // ---------------------------------------------------------------------------
  // Zusammenfassung (Vollbild, schließbar)
  // ---------------------------------------------------------------------------
  const summary = el('div', 'cs-root');
  summary.setAttribute('role', 'dialog');
  summary.setAttribute('aria-labelledby', 'cs-title');

  const bar = el('header', 'cs-bar', 'HTL Rennweg');
  const closeBtn = el('button', 'cs-close', '✕');
  closeBtn.type = 'button';
  closeBtn.setAttribute('aria-label', 'Schließen');
  closeBtn.addEventListener('beforexrselect', (e) => e.preventDefault());
  bar.appendChild(closeBtn);

  const stripe = el('div', 'cs-stripe');
  stripe.append(el('i'), el('i'), el('i'));

  const main = el('main', 'cs-main');
  const card = el('section', 'cs-card');

  const logo = el('img', 'cs-logo');
  logo.src = logoUrl;
  logo.alt = 'Logo der HTL Rennweg';
  logo.onerror = () => { logo.hidden = true; };

  // Nur statisches, vertrauenswürdiges Markup (nie Stationsnamen in innerHTML)
  const badge = el('div', 'cs-badge');
  badge.innerHTML = badgeSvg();

  const heading = el('h2', undefined, 'Tour abgeschlossen!');
  heading.id = 'cs-title';

  const sub = el(
    'p',
    undefined,
    'Du hast alle Stationen gefunden und dir dein Abzeichen verdient.'
  );

  const visited = el('p');
  const thanks = el('p', undefined, 'Danke für deinen Besuch an der HTL Rennweg!');

  const doneBtn = el('button', 'cs-done', 'Schließen');
  doneBtn.type = 'button';
  doneBtn.addEventListener('beforexrselect', (e) => e.preventDefault());

  card.append(logo, badge, heading, sub, visited, thanks, doneBtn);
  main.appendChild(card);
  summary.append(bar, stripe, main);

  const host = el('div');
  host.append(banner, summary);

  // ---------------------------------------------------------------------------
  // Öffentliche API (in Variable, damit die Button-Handler sie aufrufen können)
  // ---------------------------------------------------------------------------
  const api: CompletionScreen = {
    element: host,
    showBanner() {
      banner.style.display = 'block';
    },
    showSummary(visitedStationNames: string[]) {
      // Namen nur per textContent (keine HTML-Injection)
      const n = visitedStationNames.length;
      visited.textContent =
        n === 0
          ? ''
          : 'Besucht ' + (n === 1 ? 'hast du die Station ' : 'hast du ' + n + ' Stationen: ') +
            joinNames(visitedStationNames) + '.';
      visited.hidden = n === 0;
      summary.style.display = 'flex';
    },
    hideSummary() {
      summary.style.display = 'none';
    },
    hideAll() {
      banner.style.display = 'none';
      summary.style.display = 'none';
    }
  };

  finishBtn.addEventListener('click', () => api.showSummary(getVisitedNames()));
  closeBtn.addEventListener('click', () => api.hideSummary());
  doneBtn.addEventListener('click', () => api.hideSummary());

  return api;
}

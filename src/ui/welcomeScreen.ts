import type { WelcomeScreen } from '@/types';

const BLUE = '#1f5fbf';
const ORANGE = '#e06a00';
const RED = '#d62f2f';

const STYLE_ID = 'welcome-screen-styles';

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
.ws-card p:last-of-type{margin-bottom:22px}

.ws-note{
  padding:10px 12px;text-align:left;font-size:14px;
  background:#fdecec;color:#8f1d1d;border-left:3px solid ${RED};border-radius:4px;
}
.ws-slot{display:flex;justify-content:center}

.ws-foot{
  flex:none;padding:12px 16px max(12px,env(safe-area-inset-bottom));
  text-align:center;font-size:13px;color:#6b7482;
}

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

.ws-logo{
  display:block;width:auto;height:auto;
  max-width:200px;max-height:72px;margin:0 auto 18px;
}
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

/**
 * Willkommensscreen vor der Session (Vollbild-App-Screen): erklärt das AR-Erlebnis
 * mit einer einzelnen Katze und enthält den Start-Button (ARButton, WebXR auf Android).
 */
export function createWelcomeScreen(
  options: { title?: string; logoUrl?: string } = {}
): WelcomeScreen {
  injectStyles();

  const {
      title = 'Entdecke die AR-Katze',
      logoUrl = '/htl_logo.png'
    } = options;

  const root = el('div', 'ws-root');

  // App-Leiste mit dreifarbigem Streifen
  const stripe = el('div', 'ws-stripe');
  stripe.append(el('i'), el('i'), el('i'));

  const logo = el('img', 'ws-logo');
  logo.src = logoUrl;
  logo.alt = 'Logo der HTL Rennweg';
  logo.onerror = () => { logo.hidden = true; };

  // Karte
  const main = el('main', 'ws-main');
  const card = el('section', 'ws-card');
  card.setAttribute('aria-labelledby', 'ws-title');

  const h1 = el('h1', undefined, title);
  h1.id = 'ws-title';

  const intro = el(
    'p',
    undefined,
    'Ein AR-Erlebnis direkt im Browser, ohne Installation. Die Handykamera zeigt ' +
      'die Umgebung, und eine virtuelle Katze erscheint vor dir.'
  );

  const howTo = el(
    'p',
    undefined,
    'Tippe auf den Start-Button und erlaube den Kamerazugriff. Richte die Kamera ' +
      'auf den QR-Code, bis die Katze erscheint. Geh um sie herum, ' +
      'sie schaut dich dabei immer an.'
  );

  const unsupported = el(
    'p',
    'ws-note',
    'Dieses Gerät unterstützt kein AR. Bitte verwende ein Android-Gerät mit Chrome.'
  );
  unsupported.hidden = true;

  const xr = (navigator as Navigator & {
    xr?: { isSessionSupported(mode: string): Promise<boolean> };
  }).xr;
  if (!xr) {
    unsupported.hidden = false;
  } else {
    xr.isSessionSupported('immersive-ar')
      .then((ok) => { unsupported.hidden = ok; })
      .catch(() => { unsupported.hidden = false; });
  }

  // Permission prompt for camera and motion sensors
  const permissionPrompt = el(
    'div',
    undefined,
    'This app needs access to your camera and motion sensors to provide an immersive experience.\n' +
    'Your privacy is important to us. We only use these permissions for the AR experience.'
  );
  permissionPrompt.id = 'permission-prompt';
  permissionPrompt.style.display = 'none'; // Hidden by default
  permissionPrompt.style.cssText = `\n    background: rgba(0, 0, 0, 0.8);\n    color: white;\n    z-index: 200;\n    text-align: center;\n    padding: 20px;\n    border-radius: 16px;\n    max-width: 400px;\n    margin: 20px auto;\n    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5);\n  `;

  // Leerer Slot; der Aufrufer hängt hier den Start-Button ein
  const startSlot = el('div', 'ws-slot');

  card.append(logo, h1, intro, howTo, unsupported, permissionPrompt, startSlot);
  main.appendChild(card);
  
  return {
    element: root,
    show() {
      root.style.display = 'flex';
    },
    hide() {
      root.style.display = 'none';
    },
    mountStartButton(button: HTMLElement) {
      button.classList.add('ws-start');
      startSlot.appendChild(button);
    }
  };
}

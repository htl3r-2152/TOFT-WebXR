import { ARApplication } from '@/ARApplication';

// Vite worker import. For other bundlers, use their worker syntax, e.g. Webpack 5:
// new Worker(new URL('./qr/qr.worker.ts', import.meta.url))
import QrWorker from '@/qr.worker.ts?worker';

// Bootstrap application instance.
// QR decoding runs in a dedicated worker so the AR loop never janks.
new ARApplication({ createQrWorker: () => new QrWorker() });

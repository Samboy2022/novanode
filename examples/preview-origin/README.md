Vite root for the **preview origin** dev server (`npm run dev`, port 5444). It is empty on purpose:
the preview origin serves only `dist/public/preview` (`__nn_relay__.html`, `__runtime_sw__.js`) plus,
once the Service Worker is in place (Phase 7), virtual URLs under `/__virtual__/`.

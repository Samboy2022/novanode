# ADR 0002 — Two-origin model and preview routing modes

**Status:** Accepted
**Date:** 2026-12-08
**Deciders:** maintainer
**Related:** `specs/11-NETWORKING-AND-SERVICE-WORKER.md` §2–§4, `specs/16-SECURITY-THREAT-MODEL.md` T3/T4/T11, `specs/06-DEPLOYMENT-AND-DEV-SETUP.md` §5–§6, stories S7.2, S7.3, S7.4

## Context
Guest apps (untrusted HTML/JS from any npm package) must render in an iframe and reach virtual servers that run in
Process Workers. If the preview shared the host's origin, a malicious package could read the host's cookies and
`localStorage` and call its APIs with the user's session. Service Workers can answer arbitrary requests only within
their own origin and scope.

## Decision
1. **Two origins.**
   - **Host origin** (e.g. `https://app.example.com`; dev `https://host.localtest.me:5443`) serves the IDE, the SDK and `__worker__.js`. It is trusted.
   - **Preview origin** (e.g. `https://preview.example.com`; dev `https://preview.localtest.me:5444`) serves only `__nn_relay__.html`, `__runtime_sw__.js` and the virtual URLs. All guest HTML/JS runs here.
   - `previewOrigin === hostOrigin` is allowed only with `boot({ unsafeSameOriginPreview: true })`, which prints a console warning.
2. **Path mode is the default** (dev and simple hosting): `previewOrigin/__virtual__/{instanceId}/{port}/{path}`, with SW client tracking and an LRU of first-segment path claims (11 §4.2).
3. **Subdomain mode is recommended for production**: `https://{instanceId}-{port}.preview.example.com/`. It needs wildcard DNS, a wildcard TLS certificate and headers on the static host (06 §6.2). It gives SPA routing and deep links that behave exactly as in production (11 §4.1).
4. The relay iframe registers the SW and hands it a per-tab `MessagePort`. `instanceId` is a UUIDv4 (T4). The SW handles only `/__virtual__/**` and client-tracked requests in path mode, and never the relay or SW script (T11).
5. Isolation headers: the host is served with COOP `same-origin` + COEP `credentialless`; the preview with COEP `credentialless` + CORP `cross-origin`; SW and relay with `Cache-Control: no-cache`.

## Consequences
- Dev needs mkcert certificates for `host.localtest.me`, `preview.localtest.me` and `*.preview.localtest.me` (S1.2).
- E2E tests always run cross-origin (15 §2), so same-origin shortcuts can't hide bugs.
- Path mode has a documented limitation: a deep link opened in a new tab without the `preview-session` parameter shows "Preview session expired".
- Guest code in Process Workers still runs on the **host** origin (16 T1/T2). This ADR does not address that. See ADR 0004.

## Alternatives considered
- *Single origin with a sandboxed iframe without `allow-same-origin`.* Rejected: the preview then can't use its own SW or storage, so Vite would not work.
- *Subdomain mode only.* Rejected as the default: it needs wildcard DNS and TLS, which raises the bar for local development and simple hosting.

# 03 — Design System (SDK Surface, Terminal & IDE Shell, Messages)

NovaNode is mostly invisible infrastructure, so its "design system" has three parts:
1. **The developer surface**: the public TypeScript API, naming rules, error format and event shapes.
2. **The visual surface**: terminal themes, the reference IDE shell, the preview chrome and error overlay.
3. **The words**: CLI output style, progress indicators, error and hint copy.

---

## 1. Public SDK design principles

| Principle | Rule |
|---|---|
| Small surface | One entry class `Runtime`; namespaces `runtime.fs`, `runtime.npm`, `runtime.storage`. No other exports except types and errors. |
| Promise-first | Every async op returns a `Promise`. Sync methods exist only where Node has them and only inside workers. |
| Web streams | stdio is `ReadableStream<Uint8Array>` / `WritableStream<Uint8Array>`; helpers `.text()` and `.lines()` exist on `ProcessHandle.output`. |
| Typed events | `runtime.on(event, listener)` returns an `Unsubscribe` function. Event names are kebab-case. |
| No hidden globals | The SDK never writes to `window`; the worker never reads host globals. |
| Errors are data | All thrown errors are `NovaError` with `code`, `message`, `hint?`, `cause?`, `details?`. |
| Paths | Always POSIX strings. Relative paths are resolved against `/project` (the default working directory). |

### 1.1 The API at a glance

```ts
import { Runtime, NovaError } from 'novanode';

const runtime = await Runtime.boot({
  workerUrl: '/__worker__.js',
  serviceWorkerUrl: '/__runtime_sw__.js',      // path on the preview origin
  previewOrigin: 'https://preview.example.com', // separate origin (16 §3)
  memoryBudgetMb: 512,
  files: { 'package.json': { file: { contents: '{"name":"app"}' } } },
});

runtime.features;            // { sharedMemory: true, syncSpawn: true, tailwindOxide: true, ... }
runtime.state;               // 'ready' | 'degraded' | ...

await runtime.fs.writeFile('src/App.tsx', code);
const off = runtime.fs.watch('src', { recursive: true }, (e) => console.log(e.type, e.path));

const install = runtime.npm.install(['react', 'react-dom']);
install.on('progress', (p) => bar.update(p));
await install.done;          // resolves { added: 34, durationMs: 1840 }

const proc = await runtime.spawn('npm', ['run', 'dev'], { terminal: { cols: 120, rows: 30 } });
proc.output.pipeTo(new WritableStream({ write: (chunk) => term.write(chunk) }));

runtime.on('server-ready', ({ port, url }) => (iframe.src = url));

const zip = await runtime.publish({ command: 'npm run build', outDir: 'dist' });
await runtime.dispose();
```

### 1.2 Naming rules

| Kind | Convention | Example |
|---|---|---|
| Classes | PascalCase nouns | `MemoryVolume`, `ProcessManager` |
| Methods | camelCase verbs | `writeFile`, `previewUrl` |
| Events | kebab-case past or state | `server-ready`, `process-exit` |
| Worker messages | kebab-case, direction-neutral | `http-response-head`, `vfs-write` |
| Error codes | Node codes where they exist (`ENOENT`), else `ERR_` + SCREAMING_SNAKE | `ERR_SYNC_UNAVAILABLE` |
| Feature flags | camelCase booleans | `sharedMemory`, `wasmThreads` |
| Files | kebab-case `.ts` | `shared-vfs.ts` |

### 1.3 Error object shape

```ts
interface NovaErrorJSON {
  code: string;            // 'ENOENT' | 'ERR_EGRESS_CORS' | ...
  message: string;         // one sentence, no trailing period for Node codes (matches Node)
  hint?: string;           // what to do next, one sentence
  pid?: number;
  path?: string;
  syscall?: string;
  details?: Record<string, unknown>;
  docs?: string;           // link to docs page, e.g. 'https://docs.novanode.dev/errors/ERR_EGRESS_CORS'
}
```

**Canonical NovaNode error codes** (Node codes are used as-is):

| Code | When | Hint (shown to users) |
|---|---|---|
| `ERR_RUNTIME_EXISTS` | Second boot with same `instanceId` | "Dispose the existing runtime or pass a new instanceId." |
| `ERR_NOT_ISOLATED` | Feature needs isolation | "Serve the page with COOP/COEP headers (see setup guide)." |
| `ERR_FEATURE_UNAVAILABLE_DEGRADED` | Feature off in degraded mode | "Open in Chrome, Edge or Firefox for full mode." |
| `ERR_SYNC_UNAVAILABLE` | `execSync` in degraded mode | "Use the async child_process API." |
| `ERR_UNKNOWN_BUILTIN_MODULE` | `require('foo:bar')` | — |
| `ERR_NOT_SUPPORTED_IN_BROWSER` | e.g. `net.connect` to the internet | "Use fetch() or an HTTP API instead." |
| `ERR_NATIVE_ADDON` | `.node` binary required | "This package needs a native binary. Try <alternative>." |
| `ERR_EGRESS_CORS` | Outbound request blocked by CORS | "The server must allow CORS, or configure an egress proxy." |
| `ERR_REGISTRY_UNREACHABLE` | npm fetch failed / opaque 404 | "Check the package name and your connection." |
| `ERR_INTEGRITY` | Tarball hash mismatch | "The download was corrupted; retry." |
| `ERR_PEER_CONFLICT` | e.g. react ≠ react-dom | "Install matching versions or use --force." |
| `ERR_MEMORY_BUDGET` | Budget exceeded | "Delete files or raise memoryBudgetMb." |
| `ERR_PROCESS_LIMIT` | > 32 processes | "Stop unused processes." |
| `ERR_WORKER_CRASHED` | Worker died unexpectedly | "See runtime.diagnostics() for the crash report." |
| `ERR_ARTIFACT_MISMATCH` | SDK, worker or SW built from different builds (06 §10) | "Reload the page; serve __worker__.js and the Service Worker with Cache-Control: no-cache." |
| `ERR_EGRESS_BLOCKED` | Guest request to the host origin (16 T1) | "Guest code may not call the host origin; add the URL to the egress allow-list if this is intended." |
| `ERR_PACKAGE_NOT_FOUND` | Registry 404 (12 §2) | "Check the package name for typos." |
| `ERR_TAR_PATH` | Tarball entry escapes the package dir (12 §6) | "The package tarball is malformed or malicious; it was not installed." |
| `ERR_INTERNAL` | Unexpected non-Nova error converted at a boundary | "This is a NovaNode bug; please report it with runtime.diagnostics()." |

Node-defined codes are also used with Node's exact wording and class: `ERR_UNKNOWN_BUILTIN_MODULE`, `ERR_PACKAGE_PATH_NOT_EXPORTED`, `ERR_REQUIRE_ASYNC_MODULE`, `ERR_INVALID_ARG_VALUE`, `ERR_NOT_SUPPORTED`. The catalogue lives in `src/shared/error-catalogue.ts`.

---

## 2. Visual tokens (reference IDE shell + terminal)

The library ships **themes for xterm.js** and an **optional reference IDE shell** (`examples/ide-shell`) that the host
app may copy. Tokens are CSS custom properties so host apps can rebrand.

### 2.1 Colour tokens

| Token | Dark (default) | Light | Use |
|---|---|---|---|
| `--nn-bg` | `#0B1020` | `#FFFFFF` | Terminal + panels background |
| `--nn-surface` | `#121933` | `#F5F7FB` | Tabs, toolbars |
| `--nn-border` | `#243056` | `#D9DEEA` | Dividers |
| `--nn-text` | `#E6EAF5` | `#111827` | Primary text |
| `--nn-text-muted` | `#8A94B3` | `#5B6478` | Secondary text, timestamps |
| `--nn-accent` | `#4F7CFF` | `#2F5BEA` | Focus ring, links, cursor, primary buttons |
| `--nn-success` | `#22C55E` | `#15803D` | Exit 0, "ready", installed |
| `--nn-warning` | `#F59E0B` | `#B45309` | Degraded mode, deprecations |
| `--nn-danger` | `#EF4444` | `#B91C1C` | Errors, exit ≠ 0, crashed |
| `--nn-info` | `#38BDF8` | `#0369A1` | Server ready URLs |

All text/background pairs meet WCAG 2.1 AA (≥ 4.5:1) in both themes. A **high-contrast** theme (`hc`) uses pure
black/white with yellow accent `#FFD400`.

### 2.2 ANSI palette (xterm.js `ITheme`)

| ANSI | Dark | Light |
|---|---|---|
| black / brightBlack | `#1B2238` / `#4B587C` | `#2E3440` / `#6B7280` |
| red / brightRed | `#EF4444` / `#F87171` | `#B91C1C` / `#DC2626` |
| green / brightGreen | `#22C55E` / `#4ADE80` | `#15803D` / `#16A34A` |
| yellow / brightYellow | `#F59E0B` / `#FBBF24` | `#B45309` / `#D97706` |
| blue / brightBlue | `#4F7CFF` / `#7C9CFF` | `#2F5BEA` / `#3B82F6` |
| magenta / brightMagenta | `#C084FC` / `#D8B4FE` | `#7E22CE` / `#9333EA` |
| cyan / brightCyan | `#38BDF8` / `#7DD3FC` | `#0369A1` / `#0284C7` |
| white / brightWhite | `#E6EAF5` / `#FFFFFF` | `#374151` / `#111827` |

### 2.3 Typography

| Role | Font stack | Size | Line height |
|---|---|---|---|
| Terminal | `"JetBrains Mono", "Fira Code", ui-monospace, Menlo, Consolas, monospace` | 13 px (desktop), 12 px (≤ 480 px wide) | 1.25 |
| Editor (host) | same as terminal | 14 px | 1.5 |
| UI | `Inter, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif` | 13 px body, 12 px meta, 15 px titles | 1.4 |

Fonts are **self-hosted** (never a third-party CDN) because COEP blocks CDN fonts without CORP/CORS.

### 2.4 Spacing, radius, motion
Spacing scale 4 px (4, 8, 12, 16, 24, 32). Radius 6 px for panels, 4 px for buttons, 999 px for status pills.
Motion: 120 ms ease-out for panel toggles; respect `prefers-reduced-motion` (no spinners → static dots).

### 2.5 Status pills

| Status | Label | Colour token | Icon (Lucide) |
|---|---|---|---|
| Runtime `ready` | Ready | `--nn-success` | `circle-check` |
| Runtime `degraded` | Limited mode | `--nn-warning` | `triangle-alert` |
| Runtime `booting` | Starting… | `--nn-text-muted` | `loader` |
| Runtime `failed` | Failed | `--nn-danger` | `circle-x` |
| Process `running` | Running | `--nn-info` | `play` |
| Process `exited` (0) | Exited 0 | `--nn-success` | `check` |
| Process `exited` (≠0) / `crashed` | Exited 1 / Crashed | `--nn-danger` | `x` |
| Port `listening` | :5173 | `--nn-accent` | `globe` |

---

## 3. Reference IDE shell layout

```
┌────────────────────────────────────────────────────────────────────────────┐
│ Toolbar: project name · status pill · [Run] [Stop] [Publish] · ⚙          │
├──────────────┬───────────────────────────────┬─────────────────────────────┤
│ File tree    │ Editor (host: Monaco/CodeMirror)│ Preview                    │
│ (fs.watch)   │                                │ ┌ URL bar  ⟳  ↗ open      ┐ │
│              │                                │ │ iframe (preview origin)  │ │
│              │                                │ └──────────────────────────┘ │
├──────────────┴───────────────────────────────┴─────────────────────────────┤
│ Terminal tabs: [bash 1] [npm run dev ●] [+]      Problems (2)  Ports (1)   │
│ xterm.js                                                                   │
└────────────────────────────────────────────────────────────────────────────┘
```

- **Mobile (< 768 px):** single column with a bottom tab bar: Files · Code · Preview · Terminal.
- **Ports panel:** lists `server-ready` ports with "Open preview" and "Copy URL".
- **Problems panel:** fed by the preview bridge (FR-12.2) and process stderr parsers (Vite/TS errors).
- **Degraded banner:** one line at the top: "Limited mode: this browser can't share memory between threads. Tailwind v4 and sync commands are off." with a "Why?" link.

## 4. Preview chrome and error overlay

The preview bridge (injected into HTML responses) adds **no visible UI by default**. It posts messages to the host.
The host renders the overlay. Overlay spec:

| Element | Spec |
|---|---|
| Container | Full-size over the iframe, `--nn-bg` at 96 % opacity, scrollable |
| Title | Error class + message, 15 px, `--nn-danger` |
| Frame | `src/App.tsx:12:7` link (click → host opens file at line) |
| Code frame | 5 lines of context, offending column underlined |
| Actions | "Dismiss", "Copy error", optional host-supplied "Fix with AI" |

## 5. CLI output style (what users see in the terminal)

- NovaNode's own commands (`npm`, shell errors) mirror real npm/bash output so tutorials still make sense.
- Prefix internal notices with a dim `[novanode]` tag; never prefix guest program output.
- Install progress: one updating line, e.g. `⠼ fetching 41/118 packages · 3.2 MB` → final `added 118 packages in 2.4s`.
- Server ready line (printed by the runtime after the guest's own output): `➜  Preview: https://preview.example.com/__virtual__/a1b2/5173/`
- Errors: red `npm ERR!` / `bash: foo: command not found` exactly like the originals; then a dim hint line from the error catalogue if one exists.
- Colours only through ANSI escapes; respect `NO_COLOR` and `FORCE_COLOR` env vars.

## 6. Accessibility

| Area | Rule |
|---|---|
| Terminal | `screenReaderMode` toggle in settings; announce process exit and server-ready via an `aria-live="polite"` region. |
| Keyboard | Every IDE action reachable by keyboard; terminal focus trap escapable with `Ctrl+Shift+E` (configurable). |
| Contrast | AA for all themes; HC theme for low vision. |
| Motion | Respect `prefers-reduced-motion`. |
| Zoom | Terminal font size follows `Ctrl +/-`; re-fit on change. |

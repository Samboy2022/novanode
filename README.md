# NovaNode

A browser-native Node.js runtime. NovaNode turns a browser tab into a small Node.js computer: an in-memory POSIX
filesystem, Web Worker "processes", a Node 22 standard-library layer, an in-browser `npm install`, virtual HTTP and
WebSocket servers served through a Service Worker, Vite + Tailwind CSS v4 with HMR, and an `xterm.js` bash shell.
**No backend container ever runs user code.**

> **Status:** pre-alpha. The specification pack is complete; implementation follows [`BUILD-PLAN.md`](BUILD-PLAN.md)
> milestone by milestone (M0 → M7).

## Start here

| Document | What it is |
|---|---|
| [`00-README.md`](00-README.md) | Map of the spec pack, glossary, version targets |
| [`CLAUDE.md`](CLAUDE.md) | Golden rules, layout, commands, style (read first if you are an AI agent) |
| [`BUILD-PLAN.md`](BUILD-PLAN.md) | Phased execution plan and progress tracker |
| [`specs/`](specs/) | Numbered specs `01`–`16` (architecture is `specs/05-ARCHITECTURE.md`) |
| [`docs/VERSIONS.md`](docs/VERSIONS.md) | Pinned tool and dependency versions |
| [`docs/adr/`](docs/adr/) | Architecture decision records |

## Licence

To be decided by the owner (Misnova Technologies Ltd) before the first public release.

# Tiny Bunny

A lightweight desktop Agent Desktop Environment (ADE) powered by the open-source [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) Bunny coordinator runtime, with full compatibility for official MiniApps.

> **Status**: Design finalized; M0 bootstrap in progress.  
> **Disclaimer**: Independent community/experimental project, not affiliated with or endorsed by MiniMax.

## Core Design

- **Narrow vertical Bunny chat by default**: Talk directly without managing projects, workspaces, or session lists; expand to inspect active work, the deliverable drawer, MiniApps, and settings.
- **Per-MiniApp clean context**: Switch into MiniApp detail mode when hands-on work is needed; each MiniApp has its own clean context backed by a dedicated detail Agent (`worker-lite` + that MiniApp's own MCP, inheriting the Worker model by default and independently overridable), without polluting the main Bunny thread.
- **Role-tiered models & on-demand plugin mounting**: Separate configurable models for `Bunny`, `Planner`, `Worker`, and `MiniApp Detail Agent`, with per-dispatch dynamic `mcpServers` selection so routine tasks stay lean.
- **Segment handoff with clean history archival**: Automatic or manual segment rollover archives clean `user + final assistant reply` history (stripping tool noise) for natural retrieval without a permanent session sidebar.
- **Persistent Core, detachable Shell**: Electron UI shell backed by a persistent local Node Core sidecar (`ELECTRON_RUN_AS_NODE=1`) so background tasks continue after closing the window.

See the full design specification in [docs/design/tiny-bunny-design.md](docs/design/tiny-bunny-design.md).

## License & Attribution

- First-party code in this repository is licensed under the [MIT License](LICENSE).
- Built on open-source components from [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) (MIT License, Copyright (c) 2026 MiniMax Code) and its retained third-party components (including Apache-2.0 for `sandbox-runtime`). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full licensing details.

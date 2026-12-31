# Tiny Bunny

[简体中文](README.md) · [Documentation index (Chinese)](docs/README.md) · [Build verification](docs/verification.md)

Tiny Bunny is a desktop AI assistant built on [MiniMax Code](https://github.com/MiniMax-AI/minimax-code). Give Bunny a task and keep chatting while it works in the background. Closing the window normally leaves the app running in the tray. Choose **退出 Tiny Bunny** to quit.

- Open **任务** to check progress, inspect changes or stop a task. **告诉 Bunny** puts a follow-up in the main chat for you to review and send.
- Find results in **抽屉** or search your conversation history. Each MiniApp has its own assistant and draft. **交给 Bunny** starts a draft with the app name. Add the details you want to share before sending.
- Open **蜂群协同** to choose a single worker or a team with its own coordinator. Workers can use built-in models or locally installed agent CLIs. Review team approvals in the swarm panel.

## Run from source

Use Git with submodule support, Node.js `>=22.19 <23 || >=24.2 <27` (24 LTS recommended) and pnpm 11.7.0. Sync the upstream workspace before installing dependencies.

```sh
git clone https://github.com/klarkxy/tiny-bunny.git
cd tiny-bunny
node scripts/sync-upstream.mjs
node scripts/sync-upstream.mjs --check
pnpm install --frozen-lockfile
pnpm run rebuild:native
pnpm run build:all
pnpm run start:app
```

For local UI development with Renderer HMR, run `pnpm run dev` (builds Core and Electron once, serves the Renderer on a loopback Vite dev server, strips `ELECTRON_RUN_AS_NODE` for the GUI Shell, supports `--skip-build` and `--port <n>` / `--port=<n>`, and honours `TINY_BUNNY_DATA_DIR`). On Windows, you can also double-click or run `dev.cmd` from the repository root (arguments are forwarded to `pnpm run dev`).

Open **设置 → 登录与模型** to sign in with MiniMax or Codex, enter a MiniMax API key or add a custom endpoint. Select a default model before sending a request. Press **Ctrl+K** or **Cmd+K** to open the command palette.

Use a dedicated private directory for `TINY_BUNNY_DATA_DIR` if you override the default. Keep credentials and logs private. Only install trusted MiniApps. Their Node processes can run local code.

See [AGENTS.md](AGENTS.md) for setup and CI commands, [upstream patches](patches/upstream/README.md) for runtime changes and [verification](docs/verification.md) for test coverage.

Tiny Bunny is an independent community project, unaffiliated with and unendorsed by MiniMax.

## License & Attribution

- First-party code in this repository is licensed under the [MIT License](LICENSE).
- Built on open-source components from [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) (MIT License, Copyright (c) 2026 MiniMax Code) and its retained third-party components (including Apache-2.0 for `sandbox-runtime`). See [NOTICE](NOTICE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full licensing details.

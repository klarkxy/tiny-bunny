# Tiny Bunny

[English](README.en.md) · [使用指南](docs/guide.md) · [工作器与蜂群](docs/swarm.md) · [开发与验证](docs/verification.md) · [全部文档](docs/README.md)

Tiny Bunny 是基于 [MiniMax Code](https://github.com/MiniMax-AI/minimax-code) 的桌面 AI 助手。打开窗口，直接和 Bunny 聊。它可以把事情交给后台的助手去做，再把结果带回这段对话。

比如，你让 Bunny 根据几份会议记录起草周报。等初稿时，可以继续聊别的，也可以关掉窗口，稍后从托盘回来。想知道写到哪了，展开看板就能看到进度。过几天再找这份周报，可以去抽屉找成果，或者在历史里搜当时说过的话。

## 怎么用

- **跟进任务。** 在看板里打开任务，查看执行记录、待确认的事项和文件变更。想补一句要求，点「告诉 Bunny」，确认后从主对话发送。
- **和小程序一起改。** 打开 MiniApp，右侧显示页面，左侧切换到它的专属助手。每个小程序各自保留对话和草稿。改完后，点「交给 Bunny」，填上想带回主对话的结论。
- **指定谁来做。** 在「蜂群协同」里，可以把一件事直接交给选定的工作器，也可以让协调者组队。工作器可以用内置模型，或调用本机已安装的外部 Agent。

## 从源码启动

需要支持子模块的 Git、Node.js `>=22.19 <23 || >=24.2 <27`（推荐 24 LTS）和 pnpm 11.7.0。首次安装需要联网下载上游代码、依赖和 Electron。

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

先同步上游再安装依赖，工作区会用到子模块里的包。以后没有改动源码时，在仓库根目录运行 `pnpm run start:app` 即可。

本地开发调试渲染层热重载（HMR）时，可运行 `pnpm run dev`（构建一次 Core 与 Electron，由环回 Vite 开发服务器托管 Renderer，并自动清除 `ELECTRON_RUN_AS_NODE` 后启动桌面端；支持 `--skip-build`、`--port <n>` / `--port=<n>`，并继承 `TINY_BUNNY_DATA_DIR`）。在 Windows 上也可以直接双击或运行仓库根目录的 `dev.cmd`（参数会原样转发给 `pnpm run dev`）。

窗口可以直接打开。第一次发消息前，在 **设置 → 登录与模型** 登录 MiniMax 或 Codex，也可以填写 API Key 或添加自定义模型服务。选好默认模型后，试着发一条消息。按 **Ctrl+K**（macOS 用 **⌘K**）可以快速打开命令面板。

遇到启动或账号问题，请看[使用指南](docs/guide.md)。要改代码，请先读[开发约定](AGENTS.md)和[架构说明](docs/design/tiny-bunny-design.md)。

## 许可与致谢

Tiny Bunny 是独立社区项目，与 MiniMax 官方无隶属关系，未经其官方背书。本仓库原创代码采用 [MIT 许可](LICENSE)。上游 MiniMax Code 及其他组件的版权与许可见 [NOTICE](NOTICE) 和 [第三方声明](THIRD_PARTY_NOTICES.md)。

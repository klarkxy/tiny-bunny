# Tiny Bunny 文档

[项目首页与安装](../README.md) · [English](../README.en.md)

## 使用桌面端

- [第一次使用](guide.md)涵盖模型登录、消息排队、任务跟进、成果抽屉、历史检索和小程序交接。
- [工作器与蜂群](swarm.md)从一次只读委托开始，说明如何组队、接入本机 Agent、选择工作区和排查排队原因。

## 开发与维护

| 要做的事 | 从这里开始 |
| --- | --- |
| 理解主对话、MiniApp、历史存储和进程边界 | [产品与架构](design/tiny-bunny-design.md) |
| 修改模型路由、适配器、并发、蜂群或审批 | [Workers 与 Swarm v2](design/swarm-v2-and-workers.md) |
| 更新 MiniMax Code 子模块 | [上游补丁清单与同步注意事项](../patches/upstream/README.md) |
| 本地构建、安装 Git 钩子、复现 CI | [开发约定与执行顺序](../AGENTS.md) |
| 按改动选择测试，准备 MiniApp 样本 | [验证指南](verification.md) |

## 历史实验与验收

报告保留当时的提交、测试环境和未测项。要了解当前版本覆盖了哪些检查，请查[工作流](../.github/workflows/ci.yml)。

| 阶段 | 记录的问题 |
| --- | --- |
| [M0 运行时探针](reports/m0-runtime-findings.md) | 桌面宿主能用哪些工具，角色模型如何选择，技能从哪里加载？ |
| [M3 小程序首轮测试](reports/m3-miniapp-matrix.md) | 13 个无需 Agent 的样本能否启动，页面鉴权是否生效？ |
| [M4 全量样本](reports/m4-miniapp-matrix.md) | 增加 Agent 样本后，21 个样本分别跑了哪些检查？ |
| [M5 实验总结](reports/m5-experiment-summary.md) | 哪些设计假设已有证据，哪些仍需在线或长期观察？ |
| [W6 发布前验证](reports/w6-release-verification.md) | 在 `7265140` 上通过了哪些桌面和真实模型场景？该基线早于统一工作器和 Swarm v2。 |

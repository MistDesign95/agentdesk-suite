# AgentDesk Local

[![自动验证](https://github.com/MistDesign95/agentdesk-suite/actions/workflows/verify.yml/badge.svg)](https://github.com/MistDesign95/agentdesk-suite/actions/workflows/verify.yml)

在一台电脑上，把多个 AI 客户端、项目台账和创作软件接在一起。新项目推荐**镜头制**。你在群里指定谁做哪一镜，执行者读镜头包、交活并留下下一步。中台只记账不派活，分工、返工和验收由你决定。

**从空库启动** · Windows 优先 · Node.js 24+ · 默认仅监听本机 · 不附带账号、模型、项目、技能包或记忆

## 第一次使用

**最小组合为 Node.js 24+、Agent Desk 和同级的 Project Hub。** 下载源码并解压，保留原目录结构，在根目录打开终端。工作台自带台账入口，基础流程无需安装 npm 依赖、Python、模型客户端或创作软件。

```sh
node verify.mjs
```

> **验证范围**　测试使用临时空库和虚构数据，运行真实的本地派单、镜头交付、补录、复盘和备份恢复。**模拟测试只覆盖协议和程序逻辑。** 通过自测不能证明 Cinema 4D、After Effects、Marvelous Designer、Photoshop 或 Spine 已连通。接入宿主后，请在空白工程或副本中另行检查保存、重开和回读。

### 走完第一镜

[跟着示例提交一行字幕](project-hub/使用说明.md) 从空库开始，涵盖启动、建项目、绑定群、派活、验收前检查和复盘。示例只需两个终端和浏览器。按教程操作时无需提前启动服务。

| 你要做的事 | 从哪里开始 |
| --- | --- |
| 建群和派活 | 在根目录运行 `node start.mjs`，打开 [Agent Desk](http://127.0.0.1:18400/)，把群绑定到台账项目。按 Ctrl+C 停止服务。 |
| 读镜头包、交活 | [执行者接入说明](agent-desk/接入说明.md) 中的 `desk shot`、`desk deliver` 和 `desk flow`。用实际席位、镜号和派活单号操作。 |
| 回顾与记账 | `desk note` 记一笔，由[中台](project-hub/PROTOCOL-中台.md)核对原话、需求和版本。新项目无需先建工作包。 |
| 接模型或专业软件 | 先选一个客户端，用 CLI 或本机 HTTP MCP 连接工作台。按需启用[单个软件桥](mcp/README.md)，用到 Python 时单独准备 Python 3.12 虚拟环境。 |

文中的 `desk` 在根目录写作 `node agent-desk/desk.mjs`。工作台不会替你开通模型服务。

## 让席位继续工作

席位代表群里的职责，背后的会话可以更换。先用手动模式跑完一镜，再按需启用[自唤醒、自建会话、自接班和席位管家](docs/seats.md)。

| 场景 | 工作台的处理方式 |
| --- | --- |
| 新单到达 | Codex 可将提醒送进已绑定会话。工作台在实际领单后才标记领取。 |
| 新成员加入 | 选定模型和思考强度，本次勾选自动建窗。Codex 直接建会话，Antigravity 交给指定的席位管家代建。 |
| 上下文将满 | 先留交班信息，再切换到新会话。Codex 可另行开启按输入用量换班。 |
| 有席位失联 | 管家核对待办、唤醒和绑定。先做只读巡检，需要归档旧窗时由用户另选。 |

这些自动操作默认关闭。基础安装不需要任何模型账号。可在根目录运行 `node agent-desk/verify-lifecycle.mjs` 用模拟客户端试验接班和故障处理。

## 加入独立台账看板和额度面板

只加额度面板时，停止原服务并运行 `node start.mjs --quota` 即可。只有独立台账看板需要下面的 npm 安装和构建步骤。首次安装需要访问 npm。在根目录执行以下命令可同时启动两个附加面板。

```sh
npm --prefix project-hub ci
npm --prefix project-hub run build
node start.mjs --board --quota
```

打开 [工作台](http://127.0.0.1:18400/)、[台账](http://127.0.0.1:17820/) 或 [额度](http://127.0.0.1:17799/)。只需其中一个附加服务时，保留相应参数。端口冲突时核对启动日志，一并更新工具挂件中的地址。

## 体系如何运作

```mermaid
flowchart LR
  U[用户] -->|派单与审批| D[Agent Desk]
  D <-->|CLI 或 MCP| A[执行席位]
  D <-->|按项目绑定和推送卡片| H[Project Hub]
  A -->|读取任务与验收条件| H
  A -->|占用与排队| M[本地软件桥]
  M -->|输出与回读证据| V[版本和检查]
  V --> H
  H -->|收尾与跨项目对照| R[复盘候选]
  R -->|选择去向| U
  U -->|授权采用| K[本地知识目录]
  K -->|检索与使用登记| H
```

| 从这里进入 | 可直接使用的功能 |
| --- | --- |
| [工作台](agent-desk/README.md) | 群聊、领单、讨论、文件批注、交班、软件队列、台账联动 |
| [项目台账](project-hub/README.md) | 镜头需求、执行线、版本、时间线、反馈、检查、收尾与跨项目复盘 |
| [软件与 MCP](mcp/README.md) | Cinema 4D、After Effects、Marvelous Designer、Photoshop、Spine，含客户端配置模板和离线测试 |
| [知识轮转](rotation/README.md) | 证据复核、采用登记、查重、适用范围和归档候选 |
| [可选面板与工具](docs/addons.md) | 拼图审阅、PSD 绑定校准、额度看板、台账元数据备份与恢复 |
| [协作流程](docs/workflow.md) | 从按镜接单到交付复盘的操作顺序、角色边界和异常处理 |
| [本地数据边界](docs/privacy.md) | 运行时写入位置、信任范围、对外分享前的检查项 |

## 验证

[GitHub Actions](.github/workflows/verify.yml) 在主分支推送和面向主分支的拉取请求上，用 Windows、Ubuntu 和 Node.js 24 运行四组自测并构建看板。可在根目录分别运行 `node verify.mjs`、`node agent-desk/smoke.mjs`、`node agent-desk/verify-lifecycle.mjs` 和 `node project-hub/test/selftest.mjs`。知识轮转自测为 `python -B rotation/test_rotation.py`。另见 [MCP 离线自检](mcp/README.md#离线自检)。

默认无模型、无客户端唤醒、无账户探针、无会话日志导入。仅在可信的单用户机器上运行，不向外网转发端口。程序运行后会产生私人数据，分享时请使用干净的源码副本。

## 许可

本套件自有代码采用 [MIT 许可证](LICENSE)。分发代码或其实质性部分时请保留版权和许可声明。Cinema 4D 扩展保留自身的 MIT 声明。外部软件、服务及第三方依赖遵循各自的许可，详见 [MCP 说明](mcp/README.md)。

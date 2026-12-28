# AgentDesk Local

在一台电脑上，把多个 AI 客户端、项目台账和创作软件接在一起。你在群里派活，执行者从自己的客户端领单，审阅者按版本核对结果。换会话时，接手人能看到上次做到哪、证据在哪里和下一步要做什么。

**从空库启动** · Windows 优先 · Node.js 24+ · 默认仅监听本机 · 不附带账号、模型、项目、技能包或记忆

## 先试工作台

下载源码并解压，在根目录打开终端。基础工作台只依赖 Node 内置模块。

```sh
node verify.mjs
node start.mjs
```

验证过程在临时目录建立虚构任务，检查派单、复盘、模拟 AE 面板、额度接口和备份恢复，随后清理。启动后访问 [Agent Desk](http://127.0.0.1:18400/)。停止时在终端按 Ctrl+C。

1. 在工作台建一个群。可以先在「工具 → 项目」中建空项目，按文件夹名绑定群。
2. 在另一个终端运行 `node agent-desk/desk.mjs register --name writer --mode resident --wake D`，在群里把 `writer` 加为成员。
3. 照网页显示的席位号入群。若显示 `S01/writer`，运行 `node agent-desk/desk.mjs join S01/writer`，随后在网页发 `@writer 请回复已收到`。
4. 运行 `node agent-desk/desk.mjs inbox S01/writer`。按实际派单编号执行 `node agent-desk/desk.mjs task T1 --seat S01/writer` 和 `node agent-desk/desk.mjs reply S01/writer --task T1 --text 已收到`。回到群里核对回复与状态。

这个手工回合演示了真实的工具调用。要让模型接手，把[接入步骤](agent-desk/接入说明.md)交给自己的客户端，配置 CLI 或带私有凭据的 HTTP MCP。工作台不会替你开通模型服务。

## 加入独立台账看板和额度面板

Desk 可以直接加载同级台账模块。要同时使用独立看板，先停止前面的服务，在根目录运行以下命令。首次安装前端依赖需要访问 npm。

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
| [项目台账](project-hub/README.md) | 文件卡片、工作包、版本、时间线、反馈、检查、收尾与跨项目复盘 |
| [软件与 MCP](mcp/README.md) | Cinema 4D、After Effects、Marvelous Designer、Photoshop、Spine，含客户端配置模板和离线测试 |
| [知识轮转](rotation/README.md) | 证据复核、采用登记、查重、适用范围和归档候选 |
| [可选面板与工具](docs/addons.md) | 拼图审阅、PSD 绑定校准、额度看板、台账元数据备份与恢复 |
| [协作流程](docs/workflow.md) | 从需求拆分到交付复盘的操作顺序、角色边界和异常处理 |
| [本地数据边界](docs/privacy.md) | 运行时写入位置、信任范围、对外分享前的检查项 |

## 验证

从根目录运行 `node agent-desk/smoke.mjs`、`node project-hub/test/selftest.mjs` 和 `node verify.mjs`。知识轮转自测为 `python -B rotation/test_rotation.py`。另见 [MCP 离线自检](mcp/README.md#离线自检)。模拟测试只覆盖协议和程序逻辑，接入真实宿主后请在空白工程或副本上检验保存与回读。

默认无模型、无客户端唤醒、无账户探针、无会话日志导入。仅在可信的单用户机器上运行，不向外网转发端口。程序运行后会产生私人数据，分享时请使用干净的源码副本。

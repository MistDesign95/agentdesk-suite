# Project Hub · 项目台账

Project Hub 把任务、版本、交接与审核记录存成项目内的文件。Agent Desk 处理对话和派工，台账提供项目状态、时间线和可回读的交接记录。CLI 与网页调用相同的业务模块。

## 启动

在本目录使用 Node.js 24 或更高版本。先按[使用说明](使用说明.md)运行 Agent Desk 和台账 CLI，就能完成一次镜头交付。命令行与自测使用 Node 内置模块。

```sh
node hub.mjs help
npm test
```

可选的独立网页看板需先构建一次，首次安装需要访问 npm。

```sh
npm ci
npm run build
npm start
```

浏览器打开 [本地看板](http://127.0.0.1:17820/)。端口被占用时以终端输出为准。若还要连接 Agent Desk，应保证两个服务使用一致的台账端口。[安装说明](安装说明.md)列出了路径和可选集成。

## 协作与代码入口

新项目优先用[镜头制](PROTOCOL.md)。用户分派任务和验收，执行者按镜号读镜头包、交活和交接，[中台](PROTOCOL-中台.md)只记账不派活。已有工作包仍可沿用。CLI 帮助里的 `hub` 是 `node hub.mjs` 的简写。

| 位置 | 功能 |
| --- | --- |
| `hub.mjs` 和 `lib/cli.mjs` | 命令路由、参数检查与文字输出 |
| `lib/store.mjs`、`fm.mjs`、`lock.mjs` | Markdown 卡片、锁和原子写入，见[文件格式](格式.md) |
| `lib/scan.mjs`、`history.mjs`、`rollup.mjs` | 检测改动、存档和画布汇总 |
| `server.mjs`、`lib/board-server.mjs`、`src/` | 环回 HTTP 服务、React 看板和构建入口 |
| `lib/shot.mjs` | 按镜号汇总需求、反馈和版本，供 Agent Desk 读取 |
| `lib/desk-link.mjs`、`retro.mjs`、`cross.mjs` | 读取关联群记录、提取候选和跨项目比较 |
| `lib/timeline*.mjs`、`ae/` | 版本来源、AE 时间线读取与合成范围映射 |
| `test/selftest.mjs` | 隔离生成临时项目，用后移除，验证 CLI、RPC、流程与空配置 |

## 运行边界

本工具面向单台可信电脑。HTTP 服务无独立登录，绑定环回地址。不要对外转发端口，也不要让不受信任的程序调用。角色字段记录操作者，不能代替操作系统的权限控制。迁移、恢复和归类可能写入或移动工程文件，先备份再执行。

版本库不附运行状态、会话、业务数据、用户知识、第三方软件和技能库。运行后 `.local/` 会有私人内容。自定义项目、素材、档案或技能路径后，这些位置也有私人内容。请勿将工作目录整体上传。发布时仅选经过检查的源码和空白模板。

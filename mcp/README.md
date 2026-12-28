# 本地 MCP 与创作软件桥接

从单个宿主开始接入。共享一个应用窗口的多个助手需要先在台账中确认占用，核实前台文件与保存状态，串行操作副本，最后回读。超时后查状态、队列和输出，避免重复提交写操作。每次只将必要的结果摘要交回台账。

| 接口 | 传输与依赖 | 接通后第一步 |
| --- | --- | --- |
| [Cinema 4D](cinema4d/src/server/index.js) | Node stdio 转本机原生 MCP HTTP，支持 JSON 和 SSE | `c4d_bridge_status` |
| [Marvelous Designer](marvelous/server.py) | Python stdio 通过本地文件队列驱动 MD 主线程插件 | `md_status` |
| [Photoshop 与 Spine](photoshop-spine/server.py) | Python stdio 接 Windows COM 和 Spine CLI | `photoshop_active_document` 或列工具 |
| [After Effects MCP](ae-mcp/client.mjs) | Node stdio 客户端，服务端另装 | `schemas` |
| [After Effects 常驻桥](ae-bridge/client/aeb.mjs) | JSX 轮询文件队列，按需启用 CEP | `status` |
| [通用脚本](dcc-kit) | AE 合成、队列与保存状态查询，C4D 盘点与回读，离线查层 | 在不含敏感内容的副本上检查目标 |

## 分发边界

本目录的自制桥接、客户端和转换工具随套件采用 [MIT 许可证](../LICENSE)。扩展 `cinema4d/src/manifest.json` 的 MIT 标识沿用该扩展自身声明，仅适用于对应扩展。以下组件由使用者依照各自授权单独配置。

- 原生 Cinema 4D 接口、旧版 `ttiimmaacc/cinema4d-mcp` 服务端、`@kumoproductions/mcp-aftereffects` 以及 Photoshop、Spine、MD、AE 宿主。
- 桌面操作可选用客户端原生功能，或按第三方 `RS-Nocsi/codex-cua-mcp` 的安装说明独立配置。桌面桥具备屏幕读取与输入权限，按需启用，不应向其他用户共享。
- 客户端内置的 Node REPL、GitHub 和创作平台连接器（如 LibTV）使用各自应用内的授权与项目绑定。先检查连接状态和可用工具，再绑定有权限的目标。不要复制整份账户配置、浏览器资料或其他用户的项目绑定。

## 安装与配置

以下命令从本目录执行。套件统一使用 Node.js 24+。需要 Python 的组件建议使用 Python 3.12 和独立虚拟环境。只安装拟使用的组件。宿主、原生插件和第三方服务请按各自授权安装。空目录启动不需要拷贝他人的配置、账户或缓存。

```powershell
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r requirements.txt
.venv/Scripts/python.exe -I -B marvelous/call.py list
.venv/Scripts/python.exe -I -B photoshop-spine/call.py list
```

[配置示例](servers.example.json) 使用常见的 stdio 客户端格式。将 `<MCP_DIR>` 和 `<VENV_PYTHON>` 分别替换为本目录、虚拟环境解释器的绝对路径，按需选取服务段，放在客户端自己的配置中。使用其他格式的客户端时，逐项填写 `command` 与 `args`。配置不会自动生效。仅启用受信任的客户端并保留写操作确认。有些接口能直接执行脚本、读取工程路径或导出素材，使用远端模型时要先确认允许发送的内容。

## Cinema 4D

启用 Cinema 4D 2026 的原生 MCP。默认地址 `http://127.0.0.1:5556/mcp`，自定义端口时调整 `C4D_MCP_URL`。桥接器从 Maxon 用户偏好读取认证文件。若安装多个版本，可用 `C4D_MCP_TOKEN_FILE` 指向当前版本的文件。切勿将文件内容写进配置模板。服务启动后通过 stdio 提供原生工具和附加状态工具。日志和工具列表缓存保存在本机用户目录的 `local-c4d-bridge` 文件夹。离线显示的缓存清单不能证明连接可用。

```powershell
python cinema4d/call.py ping
python dcc-kit/c4d/run.py inventory --dry
python c4d-translate/translate.py guide quick
```

`--dry` 只显示待执行代码。去掉后会在宿主执行 Python，调用前核对文档、渲染占用和代码内容。批量调整优先使用 [Cinema 4D 转换器](c4d-translate/README.md) 的快照、预演、构建及回读流程。`cinema4d/src/manifest.json` 是桌面扩展构建清单，也可直接选用 stdio 启动方式。

仅旧版环境需要 `cinema4d/legacy.py`。自行安装兼容的 `ttiimmaacc/cinema4d-mcp` 旧版服务和宿主插件，设置 `C4D_LEGACY_SERVER` 为其 Python 入口的绝对路径，使用其虚拟环境运行 `python cinema4d/legacy.py reviewed.py`。旧桥连接本机 5555 端口，执行指定脚本并在脚本旁写入结果。仅在可信单用户环境下按需打开，用后关闭。

## Marvelous Designer

Windows 版 MD 使用内置 Python，外部服务使用上述虚拟环境。插件管理器中添加并执行 `marvelous/Codex MD Bridge.py`。若宿主未传入脚本绝对路径，先将 `MD_BRIDGE_DIR` 指向 `marvelous` 目录，再启动宿主。默认交换区在用户主目录的 `Documents/LocalBridge/md`，可在宿主和服务端同时设置 `MD_EXCHANGE` 为同一专用绝对路径。禁止共享该目录的写权限。

- `md_status` 返回当前场景和 `scene_key`。每次编辑或导出后使用新值。多实例时只启动目标实例中的插件。
- `inbox` 接收自有 OBJ。导入时传文件名主体和单位。`md_patterns` 与 `md_pattern_lines` 可查实际裁片和边号。走缝计算、截面、制版及导出审查使用显式输入，不附带作者的纸样、参数库或设计笔记。
- `exports` 下每次新建输出目录。`md_export_project` 会改变当前保存目标。`md_disconnect` 仅停用插件计时器。重开 MD 后重新运行插件。

## Photoshop 与 Spine

Photoshop 通过 Windows COM 操作。`photoshop_export_parts` 需要新的输出目录和裁片定义，每项包含 `id`、`name` 与按层级给出的零基索引数组 `paths`。操作使用副本，先核对活动文档。

在服务进程中将 `SPINE_CLI` 设为已安装的 Spine 控制台启动器绝对路径。MCP 服务默认禁用 CLI 执行，仅在需要时设置 `SPINE_ENABLE_CLI=1`。`SPINE_VERSION` 的服务默认值为 4.3.26。`spine_cli` 直接把参数交给已安装的程序，先审查完整参数和文件位置，并指定全新日志路径。独立的 [Spine 转换器](spine-translate/README.md) 对应 4.2.43。原生二进制分析另需已获授权的 Spine Core 4.2 JS 实现，用 `SPINE_CORE_JS` 指定入口。

## After Effects

**MCP 客户端** 支持列工具和顺序调用。以下命令会安装第三方依赖。接入前检查依赖清单并按服务端要求配置本机 AE，必要时在进程环境中指定 `AE_MCP_EXE`。客户端未主动开启任意脚本求值。

```powershell
npm --prefix ae-mcp install --ignore-scripts
node ae-mcp/client.mjs schemas
```

`call` 后接 JSON 文件，内容为 `{"name":"ae_project_info","arguments":{}}` 形式的工具请求。`many` 接受请求数组。调用前先检查当前服务列出的工具名及参数。

**常驻桥** 独立于上述 MCP 服务。将 `ae-bridge` 放在仅本人可写、不会同步或上传的目录。允许 AE 脚本读写文件，使用「文件 → 脚本 → 运行脚本文件」加载 `src/ae_bridge_boot.jsx`。桥在该副本内生成 `queue`。有权写入队列的程序能以 AE 的权限执行代码。避免同时运行多个副本或在多用户可写的位置启动。

```powershell
node ae-bridge/client/aeb.mjs status
node ae-bridge/client/aeb.mjs call dcc-kit/ae/kit.jsx kitInventory '{}' --json
node ae-bridge/client/aeb.mjs translate --help
node ae-bridge/client/aeb.mjs stop
```

脚本和队列内容保留在本地。空闲时执行 `stop`，使用 CEP 时也应关闭面板。宿主探测脚本只在 Windows 使用，必须遵守本机 PowerShell 执行策略。

**可选 CEP 面板** 用于双向转换器的宿主调用与恢复。保持扩展目录结构，通过受信任的 CEP 安装流程签名并部署 `ae-bridge/cep`。在同一受控 PowerShell 会话中设置以下环境变量，从该会话启动 AE 和客户端，使它们获得同一个临时值。打开扩展面板「AE Bridge HTTP」，默认只监听本机 28160。自定义端口时两端都要设置 `AEB_CEP_PORT`。未设置访问值时仅使用文件队列。不要保存或打印访问值。

```powershell
$env:AEB_HOME = (Resolve-Path ./ae-bridge).Path
$env:AEB_ACCESS = node -p "require('node:crypto').randomBytes(32).toString('hex')"
```

`translate read` 生成快照，`show` 与 `plan` 可离线检查修改，`build` 在副本重开后比对，`deliver` 执行构建、素材收集与抽帧。需要新鲜的输出目录，运行产物和计时记录不进入分享包。

## 离线自检

以下测试使用临时文件、合成数据或模拟服务。C4D 模拟服务使用本机端口 15556，端口被占用时请先跳过此项。测试不需要启动创作软件。

```powershell
node cinema4d/test/run_tests.js
python -B marvelous/checks.py
python -B c4d-translate/test_translate.py
python -B spine-translate/test_translate.py
node --test ae-bridge/client/translate/test.mjs ae-bridge/client/translate/extended.test.mjs ae-bridge/client/translate/workflow.test.mjs
```

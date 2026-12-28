# 可选面板和工具

以下命令从仓库根目录运行。每个程序可单独使用。涉及文件处理时先准备可写副本，输出目录与源码分开。

## 额度看板

`node quota-board/server.mjs` 启动 [本机面板](http://127.0.0.1:17799/)。默认有一个空白手填栏。界面支持多项额度、过期时间、手动覆盖和分类日志。Desk 从 `GET /api/providers` 读取摘要。`POST /api/set` 以 JSON 写入本机栏位，例如 `{"id":"local","meters":{"remaining":{"label":"可用次数","value":8}}}`。需要多个栏位时从 `config.example.json` 新建本机 `config.json`，使用不同的服务 ID，适配器保留 `manual`。

默认只在本机使用。需要限制写入时为服务进程设置 `QUOTA_BOARD_TOKEN`，写入端通过 Bearer 头传入。读接口仍可本机访问。手填仅记余量，避免记录账号、账单或密钥。账户探针不随包提供。

## 视频与图片审阅

`visual-qa` 含 Node 启动器和 Python 处理程序。建议独立 Python 3.12 环境，安装 `Pillow`、`numpy` 与 `imageio-ffmpeg`，也可用 `VQA_FFMPEG` 指向自有 FFmpeg。解释器不在搜索路径时设置 `VQA_PYTHON`。

```sh
node visual-qa/vqa.mjs selfcheck --require-video
node visual-qa/vqa.mjs sheet sample.mp4 --out sheet.png --pick first-mid-last
node visual-qa/vqa.mjs board before.png after.png --pair --out compare.png
```

Desk 自动拼图默认关闭。确认依赖和本机数据目录后，可在 `agent-desk/config.json` 设 `autoSheet` 为 `true`。抽帧用于定位复核位置，时序与声音仍需播放原片检查。输出、报告与缩略图均为私人材料。

## Spine 绑定校准

`spine-rig-align` 在浏览器里显示 PSD 图层、骨骼和摆动参数，支持从草稿开始校准并保存确认版。Windows 示例使用单独环境。

```powershell
python -m venv spine-rig-align/.venv
spine-rig-align/.venv/Scripts/python.exe -m pip install -r spine-rig-align/requirements.txt
spine-rig-align/.venv/Scripts/python.exe spine-rig-align/app.py --choose
```

也可用 `--psd`、`--parameters`、`--cache-dir` 和 `--output` 明确指定位置。桌面联动时在启动 Desk 之前将 `AGENT_DESK_RIG_DIR` 设为该目录的绝对路径。PSD 缓存默认在本机应用数据目录，确认版默认写到草稿旁或 PSD 同名目录。关闭服务后按自己的留存策略处理缓存。

## AE 队列

按 [AE 软件桥](../mcp/README.md#after-effects) 启用一个受控副本。在仓库外建立一个配置目录，用环境变量 `AGENT_DESK_QUEUES_DIR` 指向它。在其中放入一个 JSON 文件，将占位值替换为桥实际生成的队列绝对路径。Desk 读取心跳、排队顺序与耗时，软件组名要与群里设置一致。

```json
{"id":"ae","team":"AE","label":"After Effects","type":"ae-bridge","dir":"<BRIDGE_QUEUE>"}
```

## 台账元数据留存

`retention` 只按明确给出的配置归集选定文本。示例路径以命令执行目录为基准，仅针对默认项目根中的项目卡、执行线、卡片、经验和部分收尾文件。先确认这些位置属于你并已获授权。运行后产生的对象、清单、排除记录和恢复映射都包含本地信息。

```sh
node retention/collect.mjs --config retention/config.example.json --dry-run
node retention/collect.mjs --config retention/config.example.json
node retention/restore.mjs --manifest retention/.local/objects-store/latest-success.json --dest retention/.local/recovered
```

第一次先看预检数量，再执行第二条。选中内容按 SHA-256 去重，写入校验成功后才推进最近成功清单。恢复必须使用尚未存在的新目录，只从自有可信清单恢复。恢复文件需按映射核对后再手动接回。此配置不覆盖工程本体、附件、Desk 数据库和外部知识库，请独立备份。

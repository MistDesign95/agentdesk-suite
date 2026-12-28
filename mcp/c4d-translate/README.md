# Cinema 4D 双向转换

## 快速调用

在此目录运行 `python translate.py status` 查看本机连接和渲染占用。`python translate.py read scene.c4d -o draft` 建立可编辑快照。`read --current` 只用于查看活动场景。环境设置见 [上级说明](../README.md)。

## 既有工程编辑

使用 `python translate.py show draft/edit.ai.json` 查找对象。仅在该文件的 `edits` 数组中填写修改，例如 `{"object":"Camera","param":"focalLength","value":50}`。用 `python translate.py plan draft/edit.ai.json` 确认影响范围后，运行 `python translate.py build draft/edit.ai.json -o output` 构建新副本。快照和贴图含本地内容，请放在仓库外。

## 从零创建

可把 `{"document":{"fps":24,"frames":48},"objects":[{"name":"Box","kind":"cube","size":[100,100,100]}]}` 保存为 `scene.json`，运行 `python translate.py create scene.json -o output`。父对象和材质需先于使用方声明。

## 抽帧渲染与像素对比

用 `python translate.py render changed.c4d --frames 0,12,24 --against scene.c4d` 比较指定帧。`--roi x,y,w,h` 限定矩形坐标范围。`--identical` 要求对照范围内像素完全一致。

## Take 派生与覆写

在顶层 `takes` 数组中以唯一 `name` 声明新 Take。可使用 `parent`、`copy`、`camera` 和 `renderData`。在编辑项指定 `take` 名称、`object`、`param` 或 `track` 以及 `value`。主 Take 不接受覆写。

## 渲染器边界与自建渲染器挂载

默认支持标准材质。其他渲染器的专有参数保留原样。`renderers/custom_registry.json` 提供空注册表，挂载格式由 `renderers/__init__.py` 解析，注册条目不会自动安装插件。

## 读懂报告

检查 `audit` 下的输入副本、变更和重新打开后的差异，确认目标属性与无关对象均符合预期。结构回读无法替代抽帧与画面复查。

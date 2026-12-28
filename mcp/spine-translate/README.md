# Spine 双向转换

## 快速调用

在本目录运行 `python translate.py read input.spine -o draft`，然后以 `python translate.py show draft/edit.ai.json --summary` 查看动作。使用单骨架工程，Spine CLI 版本为 4.2.43。环境设置见 [上级说明](../README.md)。

## 已有工程

仅编辑 `edit.ai.json` 文件。`edits` 中可写 `{"bone":"root","track":"rotate","gain":0.5}` 来缩放现有旋转轨。`python translate.py plan draft/edit.ai.json` 核对命中骨骼和动作。确认后用 `python translate.py build draft/edit.ai.json -o output` 构建新工程。

## 从零绑定

从新文件开始，指定 `name`、`fps`、`images` 和 `rig`。在 `rig.bones` 中按父子顺序写入 `[名称, 父名称或 null, x, y, tx, ty]`。在 `rig.parts` 中指定部件的 `name`、`at` 像素坐标和绑定骨骼 `bind`。多骨骼部件可用 `grid` 设置网格行列数。图片名称不含 PNG 后缀。

## 读懂报告

检查网格权重和误差 `maxWeightSumError`、曲线控制点、动作清单和其他轨道的回读情况。最后在目标版本的编辑器中打开副本，查看关键帧、变形及贴图。

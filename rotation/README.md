# 知识轮转

项目经验留在产生它的项目里。被验证过的做法经人决定后，才进入可跨项目检索的目录。这里保留处理程序和判定流程，启动时目录为空。

## 证据从哪里来

| 环节 | 操作和判断 |
| --- | --- |
| 检索 | 先查 `node project-hub/hub.mjs find 关键词`。用现象或错误信息搜，旧结论只作线索。 |
| 日常交付 | 对已解决的异常，在绑定项目的群里单独写一行 `[软件坑] 现象 → 已验证的处理`。代码块和引文不会被当作解决记录。需要独立留存时用 `hub exp` 关联卡片。 |
| 收尾 | `hub retro -p Demo` 组合卡片、交班、检查、需求变化、绑定群里的交付与追问、实际使用记录，生成本地复盘素材。核对编号回到原证据，区分执行错误、条件变化和需求调整。 |
| 比较 | `hub cross new 主题名 --项目 DemoA,DemoB --by reviewer` 建立对照组。`hub cross build 主题名 --by reviewer` 重建材料，每轮区分新证据和已有结论，未复现的反例保留。 |
| 选去向 | 同一症状优先修订已有条目。单一项目的窄做法保留为案例，领域方法并入专题，跨项目可复用的流程再考虑独立条目。证据不足可搁置或丢弃。 |
| 写入 | `hub skill propose` 提案，人在界面选去向。`hub skill write` 按选择生成骨架或先备份已有文件，完成编辑后用 `hub skill done` 校验。外部知识目录默认未配置。 |
| 回流 | 下次真实采用后记录使用者、项目标识、结果、证据和条目标识。复盘只取匹配项目的记录，阅读与自测不登记为真实采用。 |

表中的 `hub` 代表 `node project-hub/hub.mjs`。具体参数看 `hub help` 与[收尾流程](../project-hub/PROTOCOL-收尾.md)。原始材料和生成骨架都可能含内部标识或路径，必须保留在私有空间。

## 用证据决定状态

记录结论时至少说明适用环境、复现步骤、证据位置、例外、责任人和复核日期。把可以按明确步骤重现的事实与依赖多次观察的趋势分开。前者应能独立复核，后者至少在三个可比较的场景中得到一致结果再考虑升为有效。生成类任务单独记录尝试次数和命中次数，仅凭连续失败无法判断方法不可行。

状态可由候选转为待验证、有效、存疑、待重验、已否证或已归档。新反例出现时先缩小适用范围，再重新验证。`node rotation/healthcheck.js` 默认只看本地 `project-hub/.local/entries` 中形如 `EXP-YYYYMMDD-NN.md` 的卡片，也可显式传入私有目录。检查 `**状态**`、`**复核日期**` 和证据锚点段落，超过 90 天未复核、字段缺失或格式异常时退出码为 1。工具不改卡片。用当次实测决定是否采纳。

## 使用登记与归档候选

以下示例在仓库根目录运行，需要 Python 3.10+。所有标识均为虚构占位。默认账本位于 `project-hub/.local`，与台账共享 `usage.jsonl`。可在子命令前加 `--dir 私有目录`，并为台账另设 `HUB_SKILL_USAGE` 指向对应文件。

```sh
python -B rotation/test_rotation.py
python rotation/manage.py review
python rotation/manage.py record-use --agent writer --project Demo --skill example --id one --result 已验证 --evidence local-card
python rotation/manage.py complete-project --project Demo --skills example --evidence local-summary
```

- `record-use` 采用追加写入、文件锁与重复事件检查。传入 `--directory` 时核对目录中已有模块并记录内容哈希。`check 目录` 单独检查元信息、体积和本地链接。只对受信任的自有目录使用。
- `complete-project` 的 `--skills` 填本项目**适用**的模块，以逗号分隔。包括适用却没有使用的模块，才能识别闲置情况。
- `review` 只读本地 `registry.json` 与登记事件。无登记表返回空结果。下方是字段结构，日期用 UTC，实际内容由每台机器自己维护。`retired_scopes` 中每项包含与条目结构相同的 `scope` 对象。
- 满足「最近三个适用的已完成项目均未采用」和「对应环境已停用」时，活跃条目才进入归档候选。人复核证据、依赖和替代方案后再归档，程序不会删除内容。条目级统计依赖稳定的 `--id`，缺登记时需人工确认。

```json
{
  "introduced_at": "2000-01-01T00:00:00+00:00",
  "modules": [{
    "name": "example",
    "entries": [{
      "id": "one",
      "status": "active",
      "scope": {"channel": "example", "version": "1", "renderer": "local"}
    }]
  }],
  "retired_scopes": []
}
```

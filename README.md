# dsh-context-strata

> 用途：面向使用者介绍这个插件是什么、能帮你什么、怎么安装与使用；实现细节收在文末「小字区」，开发状态与设计、验收记录不在此文件。

会话越长，每一步越贵——把全部历史每轮重发一遍的账，会随对话不断上涨。本插件让模型在平时主动整理旧内容，把单步成本压回去；原文永远找得回来，系统只在增长到阈值时提醒，何时压缩、压哪段、摘要怎么写都由模型决定。

Let the model tidy its own long sessions and write its own summaries — originals always retrievable, DSH only nudges at thresholds.

## 长会话的烦恼

会话越聊越长，有一笔账最先变得肉眼可见：**每一步的 token 成本都在涨**。模型每回答一次，都要把前面的全部对话重新读一遍——第一步只读几千 token，聊到第一百步时可能要读十几万。上下文不整理，单步成本就只涨不降；而等窗口快爆了才被动处理，前面的多余开销已经全花出去了。

DSH 自带的 compaction 是最后的防爆兜底，但等它出手时有两个问题：

- **太晚才处理**：被动等到窗口快爆才压缩，之前一路上涨的单步成本一分不少地花掉了；
- **原文找不回、压什么说了不算**：系统决定压哪段、怎么写摘要，这次没写到的细节以后再也找不回。

本插件换个思路：模型平时主动整理，把上下文压回可控水平，单步成本不再随会话无限上涨；摘要由模型自己写，原文永久保留。一句话原则：**原文永存，摘要可换**——摘要写得再简略也不怕，任何被压掉的内容都能找回来，所以模型可以放心大胆地压缩。

## 它能帮你什么

- **越聊越省**：上下文每增长一段（默认 5 万 token）就提醒模型整理一次旧内容，把单步 token 成本压在可控水平，而不是一路涨到撞上限；
- **摘要由模型自己写**：真正理解这段对话的模型来决定哪些细节留、哪些舍，顺带保证整理质量；
- **想压哪段自己定**：模型可指定任意旧区间压缩，一次可处理多段，最近正在聊的内容会自动避开；
- **原文随时取回**：被压缩的原文完整保留，模型需要细节时按编号逐字取回，也能先全文搜索定位再精读；
- **摘要还能继续瘦身**：用过的小摘要可以折叠成一行指针，好让「摘要层」本身不反过来胀大，进一步压低每步成本；
- **与原生压缩配合**：原生 compaction 继续做最后兜底，两者同时开启不冲突，手动 `/compact` 也照常可用。

## 一次长会话里会发生什么

你基本不用管，模型在对话中自己完成这一套：

1. 上下文涨到阈值，插件提醒模型「这几段已经用完了，可以整理了」；
2. 模型选定要整理的旧区间，为每段写一份自包含的摘要，一次批量提交；
3. 后续需要某个细节时，模型按编号取回原文，或先搜索定位再精读；
4. 会话继续变长时，已用过的小摘要会被折叠或换成更短的版本，整体保持精简。

## 安装

前置条件：DeepSeek Harness `0.3.0-rc.2` 至 `0.3.x`，或 `0.4.0-alpha.1` 至 `0.4.x`（版本要求已在包内声明，不匹配的宿主会拒绝安装）、Node.js `^24.22.3 || >=26.13.1`。

从 npm 安装（推荐）：

```bash
dsh plugin --profile <name> add dsh-context-strata
```

`--profile` 为必填项（例如 `--profile web`），不写版本号默认装最新版；需要固定版本时在包名后加 `@x.y.z`（如 `@0.1.1`）。安装或更新后需重启 DSH 生效。

从源码安装：克隆仓库并构建后，把克隆目录作为本地插件加入 profile：

```bash
git clone https://github.com/unclelu/dsh-context-strata.git
cd dsh-context-strata
pnpm install
pnpm run build
dsh plugin --profile <name> add <克隆目录的路径>
```

## 常见问题

- **会丢内容吗？** 不会。被压缩的原文完整保留在会话日志中，随时可逐字取回；大块原文可导出到当前工作区的 `.dsh_context_strata/` 目录。
- **和原生 compaction 冲突吗？** 不冲突。本插件不修改原生触发条件，原生阈值与预算独立生效；原生压出的检查点也可被本插件继续处理。
- **子 agent、fork 出来的会话能用吗？** 能，与普通会话同权，工具与提醒同样可用。
- **统计数据存在哪？** 本机数据库中，不联网；会话日志被删后历史统计仍保留。细节见文末小字区。
- **能和选择器型裁剪插件（如 improved pruner）一起开吗？** 不要。检测到其检索工具在场时本插件会拒绝压缩，避免两套机制叠加。

## 小字区：给爱较真的你

<details>
<summary>模型可用工具一览</summary>

插件向模型提供六个工具（可见性取决于 agent 预设：`standard` 与 `minimal` 可直接调用；`ptc` 预设下经 `run_code` 以子调用形式使用）：

| 工具 | 用途 |
|---|---|
| `context_status` | 查看当前上下文状态：占用压力、内容分块表、哪些区间现在可压缩、已完成的压缩事务 |
| `context_compress` | 把指定区间的旧内容替换为模型自写的摘要；一次调用可提交多个区间 |
| `context_retrieve` | 按编号取回原文（逐字一致）；支持批量、字符分页与大块落盘 |
| `context_search` | 在全部原文与摘要中按子串全文搜索，定位后再精读 |
| `context_retire` | 把用过的小摘要折叠成一行指针（可还原） |
| `context_rewrite` | 把最新摘要替换为更短版本（必须更短且不低于最低质量下限） |

</details>

<details>
<summary>高级配置（11 项，缺省用默认值）</summary>

| 配置项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `storePath` | string | `$DSH_HOME/state/dsh-context-strata/strata.sqlite3` | 统计库路径；需位于本地文件系统 |
| `enabled` | boolean | `true` | 是否启用自动提醒；关闭只停提醒，工具手动调用仍可用 |
| `compressionEnabled` | boolean | `true` | 压缩总开关（即页签开关）：关闭停提醒并拒绝 `context_compress`／`context_retire`／`context_rewrite`，原生兜底 |
| `growthTokens` | number | `50000` | 上下文每增长多少 token 提醒一次 |
| `growthMeasurement` | `'anchor' \| 'heuristic'` | `'anchor'` | 增长计量：`'anchor'` 用请求 usage 锚定差分（推荐）；`'heuristic'` 用步进口径估算 |
| `preserveRecentBlocks` | number | `3` | 尾部最近多少个内容块不参与自动压缩候选 |
| `nudgeCooldownSteps` | number | `5` | 两次提醒之间的最小模型步数间隔 |
| `deferThreshold` | number | `3` | 模型连续推迟整理达该次数后提醒升级措辞 |
| `promptLocale` | `'auto' \| 'zh' \| 'en'` | `'auto'` | 提醒文案语言：跟随会话语言或强制中文/英文 |
| `minCandidateTokens` | number | `300` | 单个可压区间低于该值时不进候选清单 |
| `minNudgeTokens` | number | `2000` | 一次提醒的候选总量低于该值时不发出提醒 |

统计库只支持同一台机器的本地磁盘（多进程协作依赖 SQLite 的 WAL 与本地文件锁；网络文件系统、UNC 与设备命名空间路径会被明确拒绝）。库文件损坏时原库会保留在同目录并新建统计库。历史会话在插件首次成功读取前被删除则无法补记统计；历史会话不需要先补齐摘要。

</details>

<details>
<summary>开发构建</summary>

```bash
pnpm install
pnpm test          # 默认套件不调用真实模型
pnpm run typecheck
```

构建脚本会从全局安装解析宿主模块路径，本机需已装对应版本 DSH 与 Node.js。

</details>

## 许可证

[Apache-2.0](LICENSE)

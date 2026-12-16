# dsh-context-strata

> 用途：项目介绍——本插件是什么、怎么安装、怎么使用、有哪些配置项。开发状态、设计与验收记录不在此文件。

`dsh-context-strata` 是 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的一个上下文压缩插件。

DSH 自带的 compaction 会在上下文接近上限时把整段历史压成一份摘要，兜底有效，但有三个问题：压缩哪段、摘要怎么写都由系统决定，模型无法指定；压掉的原文不再能逐字找回；摘要质量一旦不佳，关键细节就此丢失。本插件换一种方式处理同一件事：

- **摘要由模型自己写**，插件只负责校验与落盘，不生成、不改写摘要正文；
- **想压哪段，模型自己指定区间**，一次调用可以提交多个区间；
- **原文永远保留**在会话日志里，压缩后随时可以按编号逐字取回——摘要只是视图，原文不会丢；
- 插件会**按上下文增长的节奏主动提醒**模型整理，而不是等到窗口快爆了才被动处理；
- 它与 DSH 原生 compaction **共存**：原生机制继续做最后的防爆兜底，本插件是模型平时主动整理的主路径。

## 工具一览

插件向模型提供六个工具：

| 工具 | 用途 |
|---|---|
| `context_status` | 查看当前上下文状态：占用压力、内容分块表、哪些区间现在可压缩、已经完成过哪些压缩事务 |
| `context_compress` | 把指定区间的旧内容替换为模型自写的摘要；一次调用可提交多个区间 |
| `context_retrieve` | 按编号取回被压缩区间的原文（逐字一致）；支持批量取回、按字符分页，也可把大块原文落盘成文件后阅读 |
| `context_search` | 在全部原文与摘要中按子串全文搜索，定位到编号后再用 `context_retrieve` 精读 |
| `context_retire` | 把用过的小摘要折叠成一行指针，省下空间又不丢失定位信息（可还原） |
| `context_rewrite` | 把最新一条摘要替换为更短的版本（新摘要必须更短且不低于最低质量下限） |

设计原则一句话：**原文永存，摘要可换。** 不管摘要写得多简略，任何被压掉的内容都能被找回，所以模型可以放心大胆地压缩。

## 安装

前置条件：

- DeepSeek Harness `0.3.0-rc.2`（本插件的版本要求已在包内声明，安装到不匹配的宿主会被拒绝）；
- Node.js `^24.22.3 || >=26.13.1`。

从 npm 安装（推荐）：

```bash
dsh plugin add dsh-context-strata@0.1.0
```

从源码安装：

```bash
git clone <本仓库地址>
cd dsh-context-strata
pnpm install
pnpm run build
```

然后将该目录作为本地插件加入你的 DSH profile。npm 安装的是预构建产物；源码安装已构建 `dist/` 后同样直接可用。安装或更新后需重启 DSH 生效。

## 配置

所有配置项如下（在插件配置中填写，缺省用默认值）：

| 配置项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 是否启用自动提醒；关闭后只剩工具手动调用 |
| `growthTokens` | number | `50000` | 上下文每增长多少 token 提醒一次模型整理 |
| `growthMeasurement` | `'anchor' \| 'heuristic'` | `'anchor'` | 增长的计量方式：`'anchor'` 用请求 usage 锚定差分（推荐）；`'heuristic'` 用步进口径估算 |
| `emergencyPct` | number | `0.95` | 紧急提醒的触发线（上下文压力达到窗口的该比例时发出紧急档提醒） |
| `preserveRecentBlocks` | number | `3` | 尾部最近多少个内容块不参与自动压缩候选 |
| `nudgeCooldownSteps` | number | `5` | 两次提醒之间的最小模型步数间隔 |
| `deferThreshold` | number | `3` | 模型连续推迟整理达到该次数后，提醒会升级措辞 |
| `promptLocale` | `'auto' \| 'zh' \| 'en'` | `'auto'` | 提醒文案语言：跟随会话语言，或强制中文/英文 |
| `minCandidateTokens` | number | `300` | 单个可压区间低于该 token 数时不进候选清单 |
| `minNudgeTokens` | number | `2000` | 一次提醒的候选总量低于该值时不发出常规提醒（紧急档不受影响） |

## 与原生 compaction 一起使用

- 原生 compaction 是防爆窗口的最后兜底，本插件是平时的主路径；两者可以同时开启，不冲突。
- 原生自动压缩的触发点可能早于本插件的紧急线。如果希望模型先走本插件的主路径整理、原生兜底尽量晚触发，可以在原生 compaction 配置中调高 `thresholdRatio`（默认 `0.8`）或调大 `headroomTokens`（默认 `65536`）。
- 手动 `/compact` 命令保持可用；原生压出的检查点也可以被本插件继续处理。

## 注意事项

- 工具可见性取决于所用的 agent 预设：`standard` 与 `minimal` 预设下模型可直接调用上述工具；`ptc` 预设下模型只能通过 `run_code` 以子调用形式使用同一批工具。
- 不要与选择器型裁剪插件（如 improved pruner）同时启用：检测到其检索工具在场时，本插件会拒绝执行压缩，避免两套机制叠加压缩。
- 子 agent 会话、从已有会话分支出的 fork 会话与普通会话同权：工具同样可用、提醒同样发送。

## 开发

```bash
pnpm install
pnpm test          # 默认套件不调用真实模型
pnpm run typecheck
```

## 许可证

[Apache-2.0](LICENSE)

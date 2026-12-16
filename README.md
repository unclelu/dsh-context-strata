# dsh-context-strata

> **Purpose**：项目入口——说明本项目是什么、状态如何、文档地图在哪。实现细节在设计文档，不在此转录。

DSH-only 上下文压缩插件：模型自写摘要、增长驱动 nudge、分层蒸馏，执行通道是宿主原生 compaction 事务——零 wire 拦截、零自有账本、与原生 compaction 共存兜底。

**Status**：M1–M5 全部完成；其后主线能力均已实施并结项——双块投影、增长驱动调度、`context_compress`（G1–G9 门 + 四连事务落盘 + 检查点原文定位索引）、`context_retrieve` / `context_search`、`context_retire` / `context_rewrite` 生命周期工具与决策点引导、批量取回与 `toFile` 落盘、锚定计量默认（`growthMeasurement:'anchor'`）、计量解析边界、投影 clone 分块结构（状态 v8）。Live 长任务验收通过（设计 §13.3），行为验收、真机样本与证据见 `docs/acceptance/ACCEPTANCE.md` 与本地 `evidence/`，结项叙事与提交哈希见 `docs/HISTORY.md`；本页只记已决状态，开发历史以 git 提交记录与本地台账为准。当前阶段为个人试用期（真机取证随自然使用进行，不另开验收会话）；个人 web profile 的 link 安装面已定案并实测激活，面向他人的公开发布/分发面仍未决（见下「安装与运行」）。全量测试与 typecheck 绿（默认套件零真实模型调用，live 面门控跳过；基线见「安装与运行」更正链）。

## 代号对照（项目内定义）

本项目历史文档与提交信息使用下列代号；权威定义在主设计 `docs/superpowers/specs/2026-12-10-dsh-context-strata-design.md`（G 见 §8.5、S 见 §13.2、M 见 §14），本表只作一句话索引。裸评审代号（评审件条目号类）不在本表：作者为本地评审文档、仓库外不可查，引用时须展开成一句话描述（约定见 `AGENTS.md`「提交信息与文档命名约定」节）。

| 代号 | 指什么 |
|---|---|
| M1–M5 | 里程碑：M1 探针 S1–S12 + 工程骨架；M2 双块投影 + 调度 + 静态 section + `context_status`；M3 `context_compress` + G1–G9 门 + 四连事务；M4 `context_retrieve` + `context_search`；M5 Live 验收 + 本页 + 配置建议值 |
| S1–S12 | 宿主契约探针（`tests/host-contract/`）：S1 批量与回滚；S2 turn 折叠；S3 检查点互操作；S4 锁与 orphan；S5 inject 落点；S6 provider/model 取值；S7 日志读取面（冷重放一致性）；S8 PTC 子调用；S9 双监听器同点；S10 压力信号；S11 多事务位置；S12 预设可见性（其中 S6/S8/S10/S12 的探针测试文件已退役删除，代号定义仍以设计 §13.2 为准；其插件面行为由 adapter / ptc-compress 等正式测试覆盖） |
| S13 | surface 分类穷举探针：宿主 63 类事件逐类型核对节点资格与 `isSurfaceEligibleType` 一致（`tests/host-contract/surface-classification.test.ts`） |
| G1–G9 | `context_compress` 校验门：G1 边缘平衡；G2 受保护节点；G3 区间自洽；G4 事务锁与 orphan；G5 尾区保护；G6 摘要成色；G7 配对完整；G8 引用新鲜度；G9 未知节点 fail-closed |
| P1 / P2 / P3 | M5 后主线：P1 nudge 质量（预算/密度）；P2 生命周期工具（`context_retire`/`context_rewrite` + 决策点引导）；P3 取回工效（批量 `items[]` + `toFile` 落盘） |

## 工具面

| 工具 | 用途 |
|---|---|
| `context_status` | 当前上下文状态：压力、块表、可压区间、已完成事务、锁状态；工具调用计数（`context_compress`/`context_retrieve`/`context_search` 三项恒在场，0 = 该路径从未使用）与已落地压缩数（plugin/native，调用数与事务数分列）。块表默认列出全部非检查点块 + 最新检查点并逐块标注保护级别（硬保护不可 force / 被取代可压 / 尾区可 force，2026-12-12 起 standing 块按 key 分级：`latest-only` 键只保表面最新一块，表外与未验证形态全保），可选参数 `blocks: relevant\|all\|none`（2026-12-12） |
| `context_compress` | 模型自写摘要批量压缩：一次调用提交全部区间（`bN` 寻址，可选 `expectSeq` 校验记忆中的块身份、可选 `force` 越过尾区软保护），每区间一个宿主四连事务；检查点末尾自动附原文定位行（`[originals: … · context_retrieve]`），回执带同源 `historyRefs` 精确集合与逐区间块身份（`compressed b0..b1(seq 1..3, 200 tokens, 2 blocks)`，2026-12-12） |
| `context_retrieve` | 按稳定历史块号 `hN` 取回原文（被压区间逐字可达）：单条 `ref` 或批量 `items[]`（≤20，`ref`/`items` 互斥，逐项独立裁决、顶层 `results[]`、`ok` 仅当全成功、失败项不牵连他项）；字符窄窗分页（`offset`/`limit`/`mode`）；大块可 `toFile` 落盘到工作区根 `.dsh_context_strata/` 托管目录后按文件读（文件名由插件生成、重复导出只覆盖自有副本、原子替换，2026-12-14） |
| `context_search` | 全局子串搜索原文块与摘要块，命中回执含 `hN` 与已压状态，精读用 `context_retrieve` |
| `context_retire` | 把短小检查点折叠成一行指针（登记在案、原文仍按 `hN` 取回，可 `restore` 还原）：折叠阈值 300 tokens 以下的非最新检查点；nudge 与 `context_status` 在可退休块存在时给出建议（2026-12-14 决策点引导） |
| `context_rewrite` | 把最新检查点摘要替换为更短的自写文本（新摘要须同时短于原文且不低于下限）：最新检查点达 500 tokens 时，nudge 与 `context_status` 给出建议（2026-12-14 决策点引导） |

摘要作者权归工作模型：插件不生成、不编辑摘要正文；原文永存于 session log，随时可取回。

> **P2 生命周期能力状态（2026-12-15）**：`context_retire`、`context_rewrite`（含 `restore`）及决策点引导已实现并由测试/契约覆盖，保留为可选能力；自然使用中零采用（工具 schema 在位，不是缺挂载），2026-12-15 用户裁定接受为已知局限，不再深究或改引导，P2-A..D 自然行为门降为不阻塞观察项。见下节「已定案与已否决」。

## 三预设工具表（部署前置声明）

工具可见性取决于 preset 成分与 restrict（部署配置，非宿主常量）。预期形态如下；不满足时以部署文档解决冲突，本插件不改宿主预设文件、不改用户配置。

| 预设 | 预期工具形态 |
|---|---|
| standard | 模型直调顶层工具：`context_status` / `context_compress` / `context_retrieve` / `context_search` / `context_retire` / `context_rewrite` |
| minimal | 同 standard：直调顶层工具 |
| ptc | 模型仅见 `run_code`；在 `run_code` 程序内以子调用形态调用同名工具（`tools.context_compress(...)` 等），同一核心管线（surface 分类修复后，2026-12-11） |

附带口径：

- 子 agent 会话：与普通会话、fork 会话同权（2026-12-11 结构修复反转旧排除定案）——工具面注册恒放行、正常调度发 nudge、可真压缩；父代理不感知子代理上下文（只要最终结果）。实现与契约测试已锁定（真实子 agent 投递、子会话 detach 清理均有用例）；live 双验收已于 2026-12-11 重启后结项——本会话同口径观察（增长行步进口径算术自洽、旧恒定高估形态未复现）、新会话派子代理实调 `context_status`（四工具在场、返回子会话自身状态；2026-12-11 时点口径，P2 生命周期两工具入册后现行注册面为六工具，同权口径不变），证据存本地 `evidence/structural-fixes-live-2026-12-11.log`（`context_compress` 写操作于子会话未实调，其执行面由契约测试真实栈锁定）。
- fork 会话：工具正常可见、正常调度（投影重放对 seed 边界与父会话一致）。真实部署面已实测（2026-12-11：真实 profile 中经「在新对话中分支」fork 当前会话作 live 检查，四工具声明齐全（2026-12-11 时点口径，现行注册面为六工具）、只读工具实调成功、父会话块可逐字取回且事务入账一致；`context_compress` 为写操作仅验声明未实调，证据存本地 `evidence/fork-live-check-2026-12-11.log`）。
- 与 selector 型 pruner（如 improved）同装：`context_compress` 检测到其检索工具在场时拒执行（`SELECTOR_PRUNER_PRESENT`），防双压叠加。

## 配置

配置表与 `src/config.ts` 逐项孪生（唯一定义源；改名/加项须同步本表）：

| 项 | 类型 | 默认 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | nudge 调度开关（关：停发自动提示，工具手动调用仍可用） |
| `growthTokens` | number | `50000` | 两次 nudge 间的增长 token 量（小窗有效值派生见设计 §6.1；计量口径随下行 `growthMeasurement`） |
| `growthMeasurement` | `'anchor' \| 'heuristic'` | `'anchor'` | 增长计量模式（可选键）：`'anchor'` 为官方 usage 锚定差分+转移规则，缺省/非法值经 `resolveGrowthMeasurement` 解析为 `'anchor'`；仅显式 `'heuristic'` 回步进口径（2026-12-12 翻默认，真实测试期，结论后可回退；锚定计量设计 §5.7） |
| `emergencyPct` | number | `0.95` | 紧急档触发线（最近请求压力比 `pressureTokens` / 窗口，设计 §6.2） |
| `preserveRecentBlocks` | number | `3` | 尾区保护的非检查点块数（设计 §8.5 G5） |
| `nudgeCooldownSteps` | number | `5` | nudge 最小间隔步数（投影累计模型步，跨轮不重置） |
| `deferThreshold` | number | `3` | 文案升级门槛：defer 连续次数达此值后常规提醒插入升级行；不影响增长阈值 |
| `maxDeferBackoff` | number | `8` | deprecated，保留兼容键：退避退役后不再读取，值不生效、既有配置不失效 |
| `promptLocale` | `'auto' \| 'zh' \| 'en'` | `'auto'` | 静态文案语言（设计 §7） |
| `minCandidateTokens` | number | `300` | 单个候选区间 tokens 下限（P1 设计 §9）：低于它的可压段只在提醒的排除汇总中出现、不进候选清单；非有限/非正回默认 300 |
| `minNudgeTokens` | number | `2000` | 一次提醒的候选总量下限（P1 设计 §9）：常规档候选总量低于它时抑制提醒（紧急档不受约束）；非有限/非正回默认 2000 |

## 与原生 compaction 的共存建议

原生 `compaction-basic` 是防爆窗兜底，本插件是主路径（模型自写）。二者真实参数（设计 §11）：

- 原生自动触发参数为 `thresholdRatio`（默认 `0.8`）与 `headroomTokens`（默认 `65536`），其有效触发点可能显著低于本插件 `emergencyPct`（`0.95`，纯文案档、不是强制机制）。
- 建议（需配置者自行核算有效触发点，本插件不替用户改配置）：将 `thresholdRatio` 调高、或将 `headroomTokens` 调大，使原生兜底晚于本插件的常规 nudge 节奏。
- 手动 `/compact` 命令保持可用；`tool-result-pruner` 保持启用（机械剪枝与语义压缩正交）；原生压出的检查点可被本插件继续蒸馏。

## egress 会话结论

Task 10 探针（2026-12-11）：对 rc.5 宿主安装面全量检索（`lib/index.js` + 类型声明共 2971 文件），无 egress-on surface / egress 会话形态（词边界命中 0；唯一子串命中为无关词 `regress`）。结论：**探针不通，按预案定案降级口径——若未来宿主引入 egress-on surface 且插件对其不可见，该类会话只发 nudge、不落事务**；rc.5 无此会话类型（现状真空安全），正常会话不受影响。注意：将来宿主引入 egress 会话时，须补代码分支 + 补探针验证方成立，降级口径不自动生效。证据存本地 `evidence/task10-egress-probe.log`。更正（2026-12-13）：基线升级 0.3.0-rc.1 后已复核核心面（`packages/core/{session,agent,agent-loop}/src`）仍无 egress 形态命中，本段结论与降级口径不变。 更正（2026-12-14）：基线跟进 0.3.0-rc.2 后复核，插件所用面源码与 rc.1 逐文件一致（仅 agent-loop 弃用配置字段 `agents` 由校验失败放宽为忽略），仍无 egress 形态，结论不变。

## 已定案与已否决（勿重议）

已决状态与否决项的唯一清单（结项叙事在 `docs/HISTORY.md`，未决项在 `HANDOVER.md`）。否决项保留在此直至重访条件出现，防止重新立项已回答的问题。

| 事项 | 定案 | 重访条件 |
|---|---|---|
| 步进锚密度校准 | 已否决（2026-12-12，用户裁定关闭；两轮探针未过验收，证据 `docs/probes/2026-12-12-density-calibration-probe.md` 与研究报告 §6） | 新提案 + 不同估计器（官方锚定 nowcast）+ 先过离线探针；裸以无重置总量作差或微调 EWMA 参数直接重启不构成重访 |
| 块定价修正（影子计量低估） | 暂不做（2026-12-14 结案）：rc.2 源码对账确认宿主固定启发价（chars/4）系有意保留、无 exact tokenizer，`measure()` 文本价与启发价恒等；`shadowedTokenCount` 为协议价（被替换区间启发价），改写写入值或换插件估计器将致宿主占用总量漂移、且与插件投影双口径；决策面已走真实 usage（anchor/calib），残余仅块显示、F1 判据与可压量量级 | 宿主推出 exact tokenizer（插件经宿主估计面自动跟随），或零改动的离线探针先证静态分类估计器分桶误差达标后议双轨；细节见 `docs/HISTORY.md` 同日条 |
| 候选单项上限（修法 B） | 不立项（2026-12-14）：收益无实测（唯一膨胀样本的忽略理由是文案许可、非候选尺寸；修法 A 后无上限照旧仍 11/11 当场提交），代价实在（排空变慢、分片摘要总成本上升、复杂度增加） | 试用期观测到「候选大到被反复跳过」样本（单候选尺寸分布与自拆提交案例登记于 `HANDOVER.md` 议题索引） |
| P2 生命周期零采用：是否继续深究 / 改引导 | 不做（2026-12-15 用户裁定）：接受为已知局限，停止挖掘自然日志与追求调用率；P2 工具与引导代码保留为已测可选能力，P2-A..D 自然行为门降为不阻塞观察项（不记通过/失败）。依据：purge 会话 15 条提醒零次生命周期调用、11 个 distinct 建议块中 10 个已被 compress 清理，无相关功能故障；工具 schema 与常驻提示在位，零采用归因未定，倾向提示竞争与行动成本（均为假设，详见 `docs/acceptance/ACCEPTANCE.md` §2.6/§2.9 与 `docs/research/2026-12-15-p2-lifecycle-zero-adoption-retro.md`） | 真实日志出现旧检查点摘要/反复摘要显著挤占预算或损害任务质量；或产品定位确需跨模型推广生命周期维护且可安排低成本对照实验（须先登记样本与判据） |
| egress 会话降级口径 | 定案未实现（见「egress 会话结论」节） | 宿主引入 egress 会话形态时补代码分支 + 探针验证，不自动生效 |
| 锚定门 1 统计封口口径 | 已封口（2026-12-14，用户裁定）：触发时真实增长 ≤60K、超调误差 ≤10K 即收；原「占比 ≥80% 落 50K±25%」判据与「离线回放器按步 5/5′ 重写后复测」前置作废（依据：现行代码 session-98ac26cc 的 11 次触发快速对账真实增长全 ≤60K、最大超调 9.88K） | 试用期出现触发时真实增长 >60K 的样本（超调 >10K） |

## 安装与运行

环境要求：Node `^24.22.3 || >=26.13.1`（`package.json` 的 `engines.node`，与宿主 `@deepseek-ai/dsh` 0.3.0-rc.2 下限同口径）；首次运行前 `pnpm install`，再 `pnpm run build` 生成 `dist/`（`tsconfig.build.json` 将 `src/` 编译至 `dist/`，`dist/` 不入库）。宿主模块路径经 `scripts/gen-host-paths.mjs` 生成解析（`DSH_HOST_MODULES` 可覆盖，未生成时显式报错、不回落本机绝对路径）。

**个人使用面（已定案，2026-12-11）**：以 link 方式将本目录装入个人 web profile。本包的安装面由 `package.json` 声明——`main`/`exports` 指向 `./dist/index.js`，`dsh.bundle.patch` 指向 `cordis.patch.yml`，该 patch 在宿主 bundle 中插入一行 `context-strata`（`config: {}`）；对等依赖的版本是宿主面定案（四个 `@deepseek-ai/dsh-*` peer 与 devDependencies 钉 `0.3.0-rc.2`，`@deepseek-ai/cordis` peer `^4.2.0` / dev `4.2.0`），运行时直接依赖仅 `zod`。实测结果：插件在 profile 中行 `active`、会话工具面可直调（2026-12-13 升级 0.3.0-rc.1 后复测仍 active，已实调 `context_status` 返回压力与块表）。更正（2026-12-14）：基线已跟进 0.3.0-rc.2，`src/` 零改动，`pnpm typecheck` 与全量测试（727 passed | 2 skipped）对 rc.2 复验通过、本会话工具面实调正常。更正（2026-12-14，结构修复）：新增计量解析边界 `src/host/measurement.ts` 收紧宿主计量面脏值（`logRevision` 等），全量测试更新为 745 passed | 2 skipped。开发期装配入口仍是 `src/index.ts` 的 `installStrata(ctx, config)`（可测装配面）与默认导出插件类 `ContextStrata`，契约/集成测试经此入口在真实宿主 agent 栈上验证。更正（2026-12-15，投影 clone 分块结构改造）：投影状态升 v8（分块节点表 ≤256 + 字段级写时复制 + 懒 shadowed 索引，v7 旧行跳种子重折、零手工迁移，宿主 rc.2 零改动），`pnpm typecheck` 与 `pnpm build` 绿，全量测试更新为 768 passed | 2 skipped（较 745 基线增 21 条通过用例，skipped 仍 2）；实测纯折叠 8000/20000 事件 6.8ms/16.6ms、真实链路混合 20000 事件 43.5ms、增量约 0.991µs/事件（证据 `evidence/projection-clone-acceptance-2026-12-15.log`），已实施并提交，插件改动需重启后生效（用户定）。更正（2026-12-16，全面审计修复）：全量测试更新为 788 passed | 2 skipped（较 768 增 20 例：配置数值单一归一入口、AnchorStore 只缓存成功、context_status 整体兜底、调度失败同键只报一次的 warn-once 共享机制），typecheck 与 build 绿；审计报告见 `.superpowers/reviews/2026-12-16-full-project-audit.md`，插件改动需重启后生效（用户定）。更正（2026-12-16，测试套件瘦身一档）：删除低价值测试 9 文件（夹具/恒真式 types 测试、阶段 0 采样与人体工学探针、宿主机制探针 S6/S8/S12、计时型 clone-bench 与 S10 压力计时，含其 harness），`src/` 零改动，全量测试更新为 766 passed | 1 skipped、typecheck 绿，无需重建 `dist`（无插件代码变更）。更正（2026-12-16，测试套件瘦身二档 A+B）：删除重复/过细测试 22 例（gates-shape 逐门段与 G8/G5 重复例、seqref-discipline 负控、identity 纯格式化孪生例、projection-golden digest 双钉、sourcekind 版本字面钉、render seq 重复例、state-schema 错型例、measurement Infinity parity 与重复负值子断言），chunk 不变式移植进 projection.test.ts，`src/` 零改动，全量测试更新为 744 passed | 1 skipped、typecheck 绿，无需重建 `dist`。

**公开发布面（仍未决）**：面向他人的分发方式（npm/GitHub 对外发布、其他用户 profile 的安装路径）尚未定案，不得以个人 link 面定案冒充；推 GitHub 前随发布项一并处理（登记见设计 §16 安装面行）。

验证命令：`pnpm test`（含宿主路径生成前置）、`pnpm run typecheck`。Live 验收套件默认跳过（零真实模型调用），仅 `STRATA_LIVE=1` 且设 `DSH_PROFILE_DIR` 时运行（规格见 `tests/live/long-task.md`）。

## 文档地图

入库文档只有本文件。其余均为本地件（`.gitignore` 已收口），按用途分放：

| 想知道什么 | 去哪 |
|---|---|
| 下一步做什么、被什么卡住、哪些要人拍板 | `HANDOVER.md`（未决项与恢复点） |
| 验收怎么判、每项现在什么状态、样本与取证原文 | `docs/acceptance/ACCEPTANCE.md` |
| 已结项的线做了什么、提交哈希与结项口径 | `docs/HISTORY.md` |
| 踩过的坑、再犯时先查什么 | `LESSONS.md` |
| 设计规格与理由、错误码、风险册 | `docs/superpowers/specs/` |
| 某条线怎么一步步实施 | `docs/superpowers/plans/` |
| 探针实测数字 / 源码研究候选 | `docs/probes/`、`docs/research/` |
| 任务台账与评审 | `.superpowers/`；原始日志在 `evidence/` |

目录全貌与每份文档一句话说明见 `docs/README.md`。后续议题与风险不再在此复述——一处在 `HANDOVER.md` 的议题索引，一处在主设计 §16 风险册，两处都改才不漂移。

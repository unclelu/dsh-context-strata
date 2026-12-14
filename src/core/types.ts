/**
 * 项目自有核心类型（设计 §4.2、§5）。
 * 纯核心层：零宿主 import，只认本文件与 `src/config.ts` 导出的类型。
 */

export type { PluginConfig } from '../config.js';

/**
 * 块的节点类别。无法归类的新节点类型标记为 `unknown`（G9 fail-closed，设计 §5.1）。
 * `standing` = 宿主环境注入块（`user/message` + 白名单 source.kind，见 adapter 分类）：
 * 其 producer 按可见表面去重，被压走即在下一 pre-step 原样重发，故恒受保护。
 */
export type BlockKind = 'user' | 'developer' | 'assistant' | 'checkpoint' | 'standing' | 'unknown';

/** Surface 块号（管 compress，单次快照内有效）。 */
export type SurfaceBlockId = `b${number}`;

/** History 块号（管 retrieve/search，append-origin 序，只增不改，终身稳定）。 */
export type HistoryBlockId = `h${number}`;

/** 当前 surface 上的一个连续块（设计 §5.1）。tier 由投影按 §5.4 派生，无持久字段。 */
export interface SurfaceBlock {
  id: SurfaceBlockId;
  kind: BlockKind;
  seqs: number[];
  tokens: number;
  tier: number;
  /**
   * standing 块的分组键（standing 分级设计 §4.1/§4.3，2026-12-12）：由宿主
   * `source.kind`+`form`+`baseline` 派生（`src/core/standing-policy.ts`），
   * 供 `classifyProtection` 判断「同组只保表面最新一块」。非 standing 块不带
   * 该字段；从单节点透传、`buildSnapshot` 逐块拷贝——漏拷则派生点恒读不到
   * key、策略静默退化为全保（评审 B1）。
   */
  standingKey?: string;
  /**
   * 宿主消息 `source.kind` 的只读透传（P1 设计 §4.1）：adapter 从消息 source
   * 原样搬运、核心层不推断。`isNudge`（提醒块识别）与候选组成标注的依据；
   * 缺失（旧日志/第三方消息）按普通块处理。升版见 PROJECTION_STATE_VERSION v6。
   */
  sourceKind?: string;
  /**
   * 退休指针标记（P2 §6.2）：块节点 seq ∈ 投影退休集合时为 true（真值才出现，
   * 普通检查点恒省略）。由 `buildSnapshot` 从 `retiredCheckpointSeqs` 派生，无持久字段。
   */
  retired?: boolean;
  /**
   * 检查点块的来源节点 seq 并集副本（P2 §6.2，`checkpointSources` 透传）；
   * 非检查点块与空来源恒省略。restore 取原文与 rewrite 回退定位的依据。
   */
  sourceSeqs?: readonly number[];
  /**
   * 传递溯源到的原文层 history 块号集（P2 §6.3）：沿来源链展开检查点层、
   * 直达非检查点 history 块，按 history 序去重；命中展开上限或为空时整字段省略。
   */
  originHistoryIds?: readonly HistoryBlockId[];
}

/** append-origin 事件流上的一个块；被 shadow 的块不消失（设计 §5.1）。 */
export interface HistoryBlock {
  id: HistoryBlockId;
  kind: BlockKind;
  seqs: number[];
  tokens: number;
  tier: number;
  shadowed: boolean;
}

/** 事务锁状态（设计 §8.5 G4）：在途事务或崩溃遗留的 unmatched start。 */
export interface LockState {
  active?: { compactionId: string; seq: number };
  orphanStart?: { compactionId: string; seq: number };
}

/** 模型路由（设计 §9：`provider` / `model` 为必填取值链产物）。 */
export interface SnapshotRoute {
  provider: string;
  model: string;
}

/**
 * 投影累计计数（Task 6 M-1/I-2 落地：reducer 顺带计数，§6.3/§6.1）。
 * 累计值随快照传递，入口层以 per-session 游标差分消费恰一次——计数本身
 * 不在 scheduler 内回查 log。
 */
export interface SnapshotCounts {
  /** 已完成模型步数（口径见 projection.ts：每条 assistant/message 计 1）。 */
  modelStepsCompleted: number;
  /** 本插件 context_compress 成功落盘事务数（compactionId 前缀判别，见 projection.ts）。 */
  compressCompleted: number;
  /** 原生压缩成功落盘事务数（只重锚基线，不清 streak/pending，§6.1 裁决）。 */
  nativeCompressCompleted: number;
  /**
   * 工具调用次数按工具名累计（投影 fold 派生，重启后重折不失——「取回面
   * 从未行使」这类事实因此可观测，而不是只能翻会话日志才知道）。
   * 计数单位是**调用**，含被门禁拒绝的 compress 调用：与落盘事务数
   * （compressCompleted / nativeCompressCompleted）分列，差额即拒绝面。
   */
  toolCalls: Readonly<Record<string, number>>;
}

/**
 * 本插件事务种类（P2 §5.3）：由 compactionId 的 `strata:<kind>:` 段判别
 * （`classifyStrataKind` 单源）；旧 id 无种类段按 `compress` 解读。
 */
export type StrataTransactionKind = 'compress' | 'retire' | 'rewrite' | 'restore';

/** 一次成功压缩事务的台账记录（§8.2 status「最近 N 次压缩事务」数据源）。 */
export interface CompressTransactionRecord {
  compactionId: string;
  /** plugin = 本插件事务（strata 前缀）；native = 原生引擎事务。 */
  origin: 'plugin' | 'native';
  /**
   * 事务种类（P2 §9.2，v7 起）：投影结算时按 compactionId 写入；原生行同样
   * 记 `compress`（靠 `origin` 区分来源）。缺省（旧行）按 compress 解读。
   */
  kind?: StrataTransactionKind;
  /** 被 shadow 的 surface 节点 seq（surface 序）。 */
  shadowedSeqs: number[];
  /** summary 事件的 shadowedTokenCount（宿主回执口径）；缺失时省略。 */
  shadowedTokenCount?: number;
  /** compaction/end 事件 seq。 */
  endSeq: number;
}

/**
 * 计量口径品牌类型（结构修复设计 §3.1）：步进口径（表面节点 tokens 和 +
 * 工具估算，不含系统提示）与校准口径（宿主 `measure()` 总量）同为裸
 * `number`，用品牌类型在编译期分家——把 `CalibrateTokens` 传给
 * `StepTokens` 参数直接编译失败。品牌能力边界如实登记：防的是品牌值
 * 之间的跨口径赋值，防不了铸造点用错原始数（构造器入参同为裸 `number`），
 * 铸造点仍须逐处核销口径定义。
 */
export type StepTokens = number & { readonly __stepTokens: unique symbol };

/** 校准口径品牌值（`measure()` 总量；见 `StepTokens` 注）。 */
export type CalibrateTokens = number & { readonly __calibrateTokens: unique symbol };

/** 步进口径铸造器（纯核心单源；adapter 与 `decide()` 内部共用同一铸造口）。 */
export function mintStepTokens(n: number): StepTokens {
  return n as StepTokens;
}

/** 校准口径铸造器（纯核心单源；仅 adapter 的 calibrate 构造点使用）。 */
export function mintCalibrateTokens(n: number): CalibrateTokens {
  return n as CalibrateTokens;
}

/** 锚定样本 kind（锚定计量设计 §5.1）：宿主 `measure()` 锚的来源类别。 */
export type AnchorKind = 'usage' | 'estimated' | 'none';

/**
 * 锚定采样面的一次样本（锚定计量设计 §5.1）：由 adapter 构造后以独立入参
 * 传入 `decide`，核心层不读宿主面。`total` 复用既有 `CalibrateTokens` 品牌，
 * 不新增品牌；`rhoAnchor` 为无量纲派生量（B 兜底比率，§5.3），由 core 侧
 * 净化。`usagePromptTokens` 为 §8 变体在样本侧的预留字段（仅 kind=`usage`
 * 时出现），本期不参与判定。`logRevision` 为日志修订序，供连续性守卫（§5.5）；
 * 其有限性由宿主计量解析边界保证（src/host/measurement.ts），核心层不再校验。
 */
export interface AnchorSample {
  total: CalibrateTokens;
  kind: AnchorKind;
  rhoAnchor?: number;
  usagePromptTokens?: number;
  logRevision: number;
}

/**
 * G6 摘要长度下限常数单源（§5.3.1）：render footer、工具描述与门判定共用下限
 * 公式，避免多份手抄源分叉。定义域 = 源 tokens；与 shadow 计量同源于
 * `tokens×4` 字符代理（和核心计量 `ceil(len/4)` 互逆）。
 */
export const MIN_SUMMARY_CHARS = 50;

/** 源字符数代理系数：tokens×4（与核心 ceil(len/4) 计量互逆）。 */
export const SOURCE_CHARS_PER_TOKEN = 4;

/** 公式下限费率：源字符 ×1%。 */
export const G6_FLOOR_RATE = 0.01;

/** 警告带下沿：trim 长 / floor < 该值硬拒，[该值, 1) 警告放行（探针定格 0.65）。 */
export const G6_WARNING_RATE = 0.65;

/** 摘要长度下限（字符）：max(50, ceil(源 tokens × 4 × 1%))，与现行下限恒等。 */
export function summaryFloorChars(sourceTokens: number): number {
  return Math.max(MIN_SUMMARY_CHARS, Math.ceil(sourceTokens * SOURCE_CHARS_PER_TOKEN * G6_FLOOR_RATE));
}

/**
 * 一次判定使用的不可变快照（设计 §4.1 硬规则 1：一份快照走到底）。
 * `bridge`：当前存活的 surface 块 ↔ 其组成的 history 块集合。
 * `counts`/`compressTransactions` 为 Task 6 增补的必备字段（M-1 计数贯通），
 * 由投影 fold 产出、snapshot 构建值拷贝冻结。
 */
export interface Snapshot {
  generation: number;
  surfaceBlocks: SurfaceBlock[];
  historyBlocks: HistoryBlock[];
  bridge: ReadonlyMap<SurfaceBlockId, HistoryBlockId[]>;
  meter: { stepTokens: StepTokens; calibrateTokens?: CalibrateTokens; contextWindow?: number };
  lock: LockState;
  /** 当前 open turn 的投影 fold 派生值（原生 boundary 扫描口径，设计 §4.2/§9）；两轮间为 null。 */
  openTurn: number | null;
  /** 投影累计计数（模型步/插件 compress/原生 compress，M-1/I-2）。 */
  counts: SnapshotCounts;
  /** 成功压缩事务台账（append 序，投影内有界保留，Task 6）。 */
  compressTransactions: readonly CompressTransactionRecord[];
  route?: SnapshotRoute;
}

/**
 * CoreEvent 的节点类别：块类别之外，reducer 还需要区分受保护头节点
 * （`system`，node0，不计入块号）与 tool-result（归入其配对 assistant 块）。
 */
export type CoreNodeKind = 'system' | BlockKind | 'tool-result';

/** 位置连续 span 替换（设计 §5.2）。 */
export interface SurfaceReplaceOp {
  op: 'replace';
  startSeq: number;
  endSeq: number;
}

/** surface 操作（项目自有译文；形状以设计 §1.3 / §5.2 静态事实为准）。 */
export type SurfaceOp = SurfaceReplaceOp;

/**
 * 宿主事件的项目自有译文（适配层在 `src/host/` 唯一翻译，核心层只认本类型）。
 * 字段集：seq/type/nodeKind/text 为事件本体；sourceEventSeqs 为全覆盖来源集合
 * （§5.2）；surfaceOp 为替换 span；compactionId/turn 供事务 fold 与锁派生
 * （turn 为 null 表示两轮间独立事务，§9）；shadowedSeqs 为被 shadow 的 seq 集合。
 */
export interface CoreEvent {
  /** 事件在 log 中的序号。 */
  seq: number;
  /** 事件类型（如 `user/message`、`compaction/start`），由适配层译文约定。 */
  type: string;
  /** 节点类别（有 surface 节点分段需求的事件才填）。 */
  nodeKind?: CoreNodeKind;
  /**
   * standing 块的分组键（standing 分级设计 §4.3.1）：adapter 在判定 standing 时
   * 由 `standingKeyOf(source)` 填入；非 standing 事件省略。核心层只透传，
   * 不重新拼装（派生单源在 `src/core/standing-policy.ts`）。
   */
  standingKey?: string;
  /**
   * 宿主消息 `source.kind` 透传（P1 设计 §4.1）：adapter 由 `message.source.kind`
   * 原样填入（与 standingKey 同路径），核心层只保存不解读；非节点事件省略。
   */
  sourceKind?: string;
  /** 节点文本（非文本事件可为空串）。 */
  text: string;
  /** 来源事件 seq 全覆盖集合（§5.2）。 */
  sourceEventSeqs?: number[];
  /** surface 操作（replace span 等）。 */
  surfaceOp?: SurfaceOp;
  /** 所属压缩事务标识。 */
  compactionId?: string;
  /** 所属 turn；null = 两轮间独立事务（§9）。 */
  turn?: number | null;
  /** 被 shadow 的 surface 节点 seq 集合（§5.2）。 */
  shadowedSeqs?: number[];
  /**
   * 节点计量（Task 6 M4）：适配层按宿主 `estimateMessage(deriveEventMessage)`
   * 口径预先定价后写入；有限非负数时 reducer 直接采用，缺失/非法回退
   * `estimateNodeTokens(text)` 占位口径（纯核心单测路径）。
   */
  tokens?: number;
  /** compaction/summary 的 shadowedTokenCount（事务台账释放量来源）。 */
  shadowedTokenCount?: number;
  /** compaction/end 的 error 标记（真 = 失败自闭，不计入完成，CONCERNS-1）。 */
  error?: boolean;
  /**
   * 工具调用事件的工具名（适配层从宿主 `data.name` 译文）：`tool/call`（顶层
   * 调用）与 `tool/ptc-dispatch`（PTC 子调用，`run_code` 内派发——PTC 预设下
   * 子调用不产生 `tool/call`，只数前者会漏计）两个宿主类型都填。
   * 非工具调用事件一律省略；reducer 只据此累计 `toolCalls`。
   */
  toolName?: string;
}

/** 结构化失败回执（设计 §4.1 硬规则 3）：错误只以此越界，不抛裸异常。 */
export interface GateResult {
  ok: boolean;
  code: string;
  detail: string;
  retryable: boolean;
}

/**
 * `span` 形态的计数单位（2026-12-13 seq 记号统一设计）。
 *
 * `nodes`：块内 surface 节点 seq 的个数（压缩范围、块身份聚合用）；
 * `seqs`：抄自宿主事件的影子 seq 集合元素个数（原生事务台账用——那种来源
 * 可能含非节点 seq，标成 `nodes` 即为不实）。
 */
export type SeqCountUnit = 'nodes' | 'seqs';

/**
 * `context_compress` 的单个区间入参（设计 §8.1；Task 7 定义、Task 8 消费）。
 * `fromBlock`/`toBlock` 为 surface 块号（`bN`，当次快照内有效，G8 裁决新鲜度）；
 * `topic` 若给出，由 txbuilder 以标题行拼在摘要文本头部（§8.1），门不消费；
 * `summary` 为模型自写纯文本（G6 裁决成色）。
 */
export interface CompressRangeInput {
  fromBlock: SurfaceBlockId;
  toBlock: SurfaceBlockId;
  topic?: string;
  summary: string;
  /**
   * 身份校验（B2，2026-12-12；2026-12-13 统一口径）：模型可附一个它认为必须
   * 落在本范围内的事件 seq——须是**节点 seq**（块内 surface 节点的事件 seq）。
   * 门 G8 校验该 seq 是否属于本范围解析出的任一块的节点集合，否则回
   * `RANGE_IDENTITY_MISMATCH` 并列出实际解析出的块身份——用来接住「记忆里的
   * bN 已漂移到别的块」这类静默压错。注意块身份里 `seq A..B` 打的是节点集合
   * （不连续时写 `seq [A,B]`），`span A..B` 只是范围描述，两者之间可能夹着
   * `tool/call`、`step/*`、`job/*` 这类非节点事件——**跨度不等于集合**，不能
   * 据跨度推断成员。缺省不校验。
   */
  expectSeq?: number;
  /**
   * 越级意图（B3）：`true` 表示已知目标块在尾区仍要求压缩，可越过**软**保护
   * （最近 `preserveRecentBlocks` 个非检查点块）。硬保护（standing / 最新
   * 检查点）不可越过。越过后果：内容离面，之后只能按 `hN` 取回。
   */
  force?: boolean;
}

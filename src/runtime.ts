/**
 * 易失态表（设计 §4.2/§4.4/§10；Task 5）。
 *
 * 唯一持有 per-session 易失态（nudge 基线、defer 状态机、会话配置快照）的
 * 模块：纯 TS 状态持有，零宿主 import（具体计算在 `core/scheduler.ts`，
 * 本模块只负责分键存取与生命周期）。重启即重置（§10 可接受），不入持久
 * 投影、不序列化。
 *
 * 会话配置冻结（§10 存储与失效点在此）：`getOrCreate` 首次观测时把配置
 * 快照入内存（拷贝+冻结，见 `createSessionRuntime`），此后同一 session 的
 * 新配置入参一律忽略；中途改配置只对新会话（或 dispose 后重建的会话）
 * 生效。调用方在每次 `decide` 时传回 `runtime.configSnapshot`。
 *
 * 持有引用纪律（M-5）：`get`/`getOrCreate` 返回活引用，调用方禁止就地修改
 * 其字段（decide 为纯函数、靠入参不被改动才可组合）；状态推进必须走
 * `set(sessionId, decide(...).newRuntime)` 回写整对象。唯一例外是工厂
 * 产出的全新对象在首次持有前由本模块组装。
 */
import type { PluginConfig } from './config.js';
import { createSessionRuntime, type SessionRuntime } from './core/scheduler.js';

export type { SessionRuntime } from './core/scheduler.js';

/** per-session 运行态表：按 sessionId 分键，dispose 时逐个清理、插件销毁时整表清理。 */
export class SessionRuntimeStore {
  readonly #sessions = new Map<string, SessionRuntime>();

  /**
   * 取已有运行态；不存在时以首次观测的配置与计量新建（基线 = 首次计量，
   * 防洪水，§10）。已存在时 `config`/`initialTotalTokens`/`step` 入参被忽略
   * （配置冻结语义，§10）。
   */
  getOrCreate(
    sessionId: string,
    config: PluginConfig,
    initialTotalTokens: number,
    step: number,
  ): SessionRuntime {
    const existing = this.#sessions.get(sessionId);
    if (existing !== undefined) return existing;
    const created = createSessionRuntime(config, initialTotalTokens, step);
    this.#sessions.set(sessionId, created);
    return created;
  }

  /** 只读已有运行态；不存在返回 undefined（不隐式创建，创建须显式走 getOrCreate）。 */
  get(sessionId: string): SessionRuntime | undefined {
    return this.#sessions.get(sessionId);
  }

  /**
   * 以 decide 的 newRuntime 等新值替换持有（调用方在每次决策后回写整对象）。
   * 禁止改为就地修改已持有对象后省略回写（M-5）：纯决策的组合性依赖
   * 「旧引用不变、新引用替换」。
   */
  set(sessionId: string, runtime: SessionRuntime): void {
    this.#sessions.set(sessionId, runtime);
  }

  /** 清理单个会话（session dispose 时调用；其后同 id 视为新会话）。 */
  dispose(sessionId: string): void {
    this.#sessions.delete(sessionId);
  }

  /** 整表清理（插件 dispose 时调用）。 */
  clear(): void {
    this.#sessions.clear();
  }
}

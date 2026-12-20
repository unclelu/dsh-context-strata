/**
 * 压缩页签客户端行为契约（真实 client.js 经 vm 载入，fake React 只模拟 hooks）：
 * - 打开/切会话立刻按需 POST 插件路由，在途显示加载，不用投影值当正文；
 * - ready 才渲染完整视图；pending/error 明确显示并只可手动重试，不轮询；
 * - 投影帧只作失效信号：去抖、在途合并 dirty、完成后补读一次；
 * - 切会话/卸载 abort 在途请求，旧会话/过期响应与卸载后的 setState 全部丢弃。
 */
import * as vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface DeferredFetch {
  url: string;
  init: any;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

function makeTransport() {
  const calls: DeferredFetch[] = [];
  return {
    calls,
    fetch(url: string, init: any) {
      return new Promise((resolve, reject) => {
        calls.push({ url, init, resolve, reject });
      });
    },
    reply(index: number, status: number, payload: unknown) {
      calls[index].resolve(new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      }));
    },
  };
}

function makeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn: () => void, ms: number) {
      const id = nextId++;
      pending.set(id, { at: now + (Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id: number) {
      pending.delete(id);
    },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let chosen: { id: number; at: number; fn: () => void } | undefined;
        for (const [id, timer] of pending) {
          if (timer.at <= target && (chosen === undefined || timer.at < chosen.at)) {
            chosen = { id, at: timer.at, fn: timer.fn };
          }
        }
        if (chosen === undefined) break;
        pending.delete(chosen.id);
        now = chosen.at;
        chosen.fn();
      }
      now = target;
    },
    get size() {
      return pending.size;
    },
  };
}

/**
 * 极简 hooks 运行时：同步 commit effect，setState 仅标脏；测试用 settle()
 * 驱动重渲染。effect 依赖浅比较、卸载执行 cleanup，并在卸载后记录非法 setState。
 */
function makeReactRuntime() {
  const rt: any = {
    hooks: [],
    cursor: 0,
    pending: [],
    dirty: false,
    mounted: false,
    updatesAfterUnmount: 0,
    hint: undefined,
    tree: null,
  };
  const schedule = () => {
    if (!rt.mounted) {
      rt.updatesAfterUnmount += 1;
      return;
    }
    rt.dirty = true;
  };
  const effect = (effectFn: () => any, deps: any[] | undefined) => {
    const index = rt.cursor++;
    let slot = rt.hooks[index];
    if (slot === undefined) {
      slot = { deps: undefined, cleanup: undefined };
      rt.hooks[index] = slot;
    }
    const prev = slot.deps;
    const changed = prev === undefined
      || deps === undefined
      || deps.length !== prev.length
      || deps.some((dep: any, i: number) => !Object.is(dep, prev[i]));
    if (changed) {
      slot.deps = deps;
      rt.pending.push({ slot, effectFn });
    }
  };
  rt.React = {
    createElement(type: any, props: any, ...children: any[]) {
      const own = { ...(props || {}) };
      if (children.length === 1) own.children = children[0];
      else if (children.length > 1) own.children = children;
      return { type, props: own };
    },
    useState(initial: any) {
      const index = rt.cursor++;
      if (rt.hooks[index] === undefined) {
        rt.hooks[index] = { value: typeof initial === 'function' ? initial() : initial };
      }
      const slot = rt.hooks[index];
      const setState = (action: any) => {
        const next = typeof action === 'function' ? action(slot.value) : action;
        if (Object.is(next, slot.value)) return;
        slot.value = next;
        schedule();
      };
      return [slot.value, setState];
    },
    useRef(initial: any) {
      const index = rt.cursor++;
      if (rt.hooks[index] === undefined) rt.hooks[index] = { current: initial };
      return rt.hooks[index];
    },
    useEffect(effectFn: () => any, deps?: any[]) {
      effect(effectFn, deps);
    },
    useLayoutEffect(effectFn: () => any, deps?: any[]) {
      effect(effectFn, deps);
    },
  };
  rt.render = () => {
    rt.cursor = 0;
    rt.pending = [];
    rt.dirty = false;
    rt.tree = rt.Component(rt.props);
    for (const queued of rt.pending.splice(0)) {
      if (typeof queued.slot.cleanup === 'function') queued.slot.cleanup();
      const cleanup = queued.effectFn();
      queued.slot.cleanup = typeof cleanup === 'function' ? cleanup : undefined;
    }
  };
  rt.mount = (Component: any, props: any) => {
    rt.Component = Component;
    rt.props = props;
    rt.hooks = [];
    rt.mounted = true;
    rt.updatesAfterUnmount = 0;
    rt.render();
  };
  rt.setProps = (patch: Record<string, unknown>) => {
    rt.props = { ...rt.props, ...patch };
    schedule();
  };
  rt.setHint = (hint: unknown) => {
    rt.hint = hint;
    schedule();
  };
  rt.unmount = () => {
    rt.mounted = false;
    for (const slot of rt.hooks) {
      if (typeof slot?.cleanup === 'function') {
        slot.cleanup();
        slot.cleanup = undefined;
      }
    }
    rt.dirty = false;
  };
  return rt;
}

async function settle(rt: any): Promise<void> {
  let stable = 0;
  for (let round = 0; round < 40; round++) {
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    if (rt.dirty) {
      rt.render();
      stable = 0;
    } else {
      stable += 1;
      if (stable >= 2) return;
    }
  }
  throw new Error('client test runtime did not settle');
}

function treeText(node: any): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(treeText).join('');
  return treeText(node.props?.children);
}

function findButtons(node: any, out: any[] = []): any[] {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findButtons(child, out);
    return out;
  }
  if (node.type === 'button') out.push(node);
  findButtons(node.props?.children, out);
  return out;
}

function findRoleButtons(node: any, out: any[] = []): any[] {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findRoleButtons(child, out);
    return out;
  }
  if (node.props?.role === 'button' && typeof node.props.onClick === 'function') out.push(node);
  findRoleButtons(node.props?.children, out);
  return out;
}

function clickButton(rt: any, label: string): void {
  const button = findButtons(rt.tree).find((candidate) => treeText(candidate).includes(label));
  if (button === undefined) throw new Error(`button not found: ${label}; tree=${treeText(rt.tree)}`);
  button.props.onClick();
}

function makeView(summary: string, overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    totals: {
      surfaceTokens: 4321,
      candidateTokens: 100,
      surfaceBlockCount: 1,
      checkpointCount: 0,
      historyBlockCount: 0,
      shadowedBlockCount: 0,
    },
    counts: {
      compressCompleted: 1,
      nativeCompressCompleted: 0,
      toolCallTotal: 0,
      lockActive: false,
    },
    blocks: [
      { id: 'blk1', kind: 'user', seqs: [1], tokens: 4321, status: 'candidate', summaryText: null },
    ],
    transactions: [
      {
        compactionId: 'c1',
        origin: 'plugin',
        kind: 'compress',
        endSeq: 3,
        grossTokens: 3000,
        summaryText: summary,
        summaryTokens: 200,
        netTokens: 2800,
        checkpointBlockId: 'blk9',
      },
    ],
    cumulativeNetTokens: 2800,
    uncomputableRows: 0,
    textsPending: false,
    ...overrides,
  };
}

function setup() {
  const source = readFileSync('client.js', 'utf8');
  const transport = makeTransport();
  const timers = makeTimers();
  const rt = makeReactRuntime();
  let definition: any;
  const sandbox: any = {
    console,
    URL,
    AbortController,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    document: { baseURI: 'http://127.0.0.1:3080/' },
    __DSH_TRANSPORT__: transport,
    __ModuleLoader__: {
      load(def: any) {
        definition = def;
      },
    },
  };
  const context = vm.createContext(sandbox);
  context.window = context;
  vm.runInContext(source, context, { filename: 'client.js' });
  const plugin = definition.factory((name: string) => {
    if (name === 'react') return rt.React;
    throw new Error(`unexpected require: ${name}`);
  });
  let component: any;
  const slotRegistrations: any[] = [];
  plugin.apply({
    slots: {
      inject(_name: string, callback: () => void) {
        callback();
      },
      register(options: unknown, target: unknown) {
        slotRegistrations.push(options);
        component = target;
        return () => undefined;
      },
    },
  });
  return {
    transport,
    timers,
    rt,
    plugin,
    slotRegistrations,
    mount(sessionId = 's1', hint: unknown = undefined) {
      rt.hint = hint;
      rt.mount(component, {
        sessionId,
        useProjection: () => rt.hint,
      });
    },
  };
}

describe('压缩页签按需读取 UI', () => {
  it('打开即 GET? 不：POST 插件路由；在途只显示加载，投影值不充正文；ready 后显示服务端完整摘要', async () => {
    const { transport, rt, mount } = setup();
    const staleProjection = makeView('STALE_PROJECTION_SENTINEL', { textsPending: true });
    mount('s1', staleProjection);

    expect(transport.calls).toHaveLength(1);
    const call = transport.calls[0];
    expect(call.url).toBe('http://127.0.0.1:3080/api/context-strata/view');
    expect(call.init.method).toBe('POST');
    expect(call.init.headers['content-type']).toBe('application/json');
    expect(JSON.parse(call.init.body)).toEqual({ sessionId: 's1' });

    await settle(rt);
    expect(treeText(rt.tree)).toContain('压缩视图加载中');
    expect(treeText(rt.tree)).not.toContain('STALE_PROJECTION_SENTINEL');

    transport.reply(0, 200, { status: 'ready', view: makeView('SERVER_SUMMARY_SENTINEL') });
    await settle(rt);
    const text = treeText(rt.tree);
    expect(text).toContain('SERVER_SUMMARY_SENTINEL');
    expect(text).not.toContain('STALE_PROJECTION_SENTINEL');
    expect(text).not.toContain('加载中');
  });

  it('pending 明确提示并可手动重试；不轮询、不渲染残缺视图', async () => {
    const { transport, timers, rt, mount } = setup();
    mount();
    await settle(rt);
    transport.reply(0, 200, { status: 'pending' });
    await settle(rt);
    expect(treeText(rt.tree)).toContain('压缩摘要尚未补齐');
    expect(treeText(rt.tree)).toContain('重试');
    expect(treeText(rt.tree)).not.toContain('加载中');

    timers.advance(60_000);
    await settle(rt);
    expect(transport.calls).toHaveLength(1);

    clickButton(rt, '重试');
    await settle(rt);
    expect(transport.calls).toHaveLength(2);
    expect(treeText(rt.tree)).toContain('压缩视图加载中');
    transport.reply(1, 200, { status: 'ready', view: makeView('AFTER_RETRY_SENTINEL') });
    await settle(rt);
    expect(treeText(rt.tree)).toContain('AFTER_RETRY_SENTINEL');
  });

  it('服务端 error 显示其可操作消息与重试；ready 却带 textsPending 防御性转入 pending', async () => {
    const { transport, rt, mount } = setup();
    mount();
    await settle(rt);
    transport.reply(0, 503, {
      status: 'error',
      error: { code: 'VIEW_REBUILD_FAILED', message: '压缩视图重建失败，请重试', retryable: true },
    });
    await settle(rt);
    expect(treeText(rt.tree)).toContain('压缩视图暂时无法显示');
    expect(treeText(rt.tree)).toContain('压缩视图重建失败，请重试');

    clickButton(rt, '重试');
    await settle(rt);
    expect(transport.calls).toHaveLength(2);
    transport.reply(1, 200, { status: 'ready', view: makeView('INCOMPLETE_SENTINEL', { textsPending: true }) });
    await settle(rt);
    const text = treeText(rt.tree);
    expect(text).toContain('压缩摘要尚未补齐');
    expect(text).not.toContain('INCOMPLETE_SENTINEL');
  });

  it('投影帧只触发失效重读：多次变更去抖合并；在途只标 dirty，完成后仅补读一次', async () => {
    const { transport, timers, rt, mount } = setup();
    mount('s1', makeView('HINT_0_SENTINEL'));
    await settle(rt);
    expect(transport.calls).toHaveLength(1);
    transport.reply(0, 200, { status: 'ready', view: makeView('INITIAL_READY_SENTINEL') });
    await settle(rt);

    rt.setHint(makeView('HINT_1_SENTINEL'));
    await settle(rt);
    rt.setHint(makeView('HINT_2_SENTINEL'));
    await settle(rt);
    timers.advance(60);
    await settle(rt);
    expect(transport.calls).toHaveLength(1);

    timers.advance(60);
    await settle(rt);
    expect(transport.calls).toHaveLength(2);
    expect(treeText(rt.tree)).toContain('INITIAL_READY_SENTINEL');
    expect(treeText(rt.tree)).toContain('正在刷新压缩视图');

    rt.setHint(makeView('HINT_3_SENTINEL'));
    await settle(rt);
    timers.advance(500);
    await settle(rt);
    expect(transport.calls).toHaveLength(2);

    transport.reply(1, 200, { status: 'ready', view: makeView('FIRST_REFRESH_SENTINEL') });
    await settle(rt);
    expect(transport.calls).toHaveLength(2);
    expect(treeText(rt.tree)).toContain('FIRST_REFRESH_SENTINEL');
    timers.advance(120);
    await settle(rt);
    expect(transport.calls).toHaveLength(3);
    transport.reply(2, 200, { status: 'ready', view: makeView('SECOND_REFRESH_SENTINEL') });
    await settle(rt);
    expect(treeText(rt.tree)).toContain('SECOND_REFRESH_SENTINEL');
    expect(transport.calls).toHaveLength(3);

    timers.advance(10_000);
    await settle(rt);
    expect(transport.calls).toHaveLength(3);
  });

  it('切会话：立即隐藏旧正文、abort 旧请求、去掉旧 hint 的重复失效；旧响应迟到也不污染新会话', async () => {
    const { transport, rt, mount } = setup();
    mount('s1', makeView('S1_HINT_SENTINEL'));
    await settle(rt);
    expect(transport.calls).toHaveLength(1);

    rt.setProps({ sessionId: 's2' });
    await settle(rt);
    expect(transport.calls).toHaveLength(2);
    expect(transport.calls[0].init.signal.aborted).toBe(true);
    expect(transport.calls[1].init.signal.aborted).toBe(false);
    expect(JSON.parse(transport.calls[1].init.body)).toEqual({ sessionId: 's2' });
    expect(treeText(rt.tree)).toContain('压缩视图加载中');
    expect(treeText(rt.tree)).not.toContain('S1_HINT_SENTINEL');

    transport.reply(0, 200, { status: 'ready', view: makeView('STALE_SESSION_RESPONSE') });
    await settle(rt);
    expect(treeText(rt.tree)).not.toContain('STALE_SESSION_RESPONSE');
    expect(treeText(rt.tree)).toContain('压缩视图加载中');

    transport.reply(1, 200, { status: 'ready', view: makeView('S2_READY_SENTINEL') });
    await settle(rt);
    expect(treeText(rt.tree)).toContain('S2_READY_SENTINEL');
  });

  it('逐笔明细展开与收起后，视图根容器都占满可用列宽，不随内容收缩', async () => {
    const { transport, rt, mount } = setup();
    mount();
    await settle(rt);
    transport.reply(0, 200, { status: 'ready', view: makeView('LAYOUT_SENTINEL') });
    await settle(rt);
    expect(treeText(rt.tree)).toContain('LAYOUT_SENTINEL');
    expect(rt.tree.props.style.width).toBe('100%');
    expect(rt.tree.props.style.minWidth).toBe(0);

    const head = findRoleButtons(rt.tree).find((node) => treeText(node).includes('省了'));
    expect(head).toBeDefined();
    head.props.onClick();
    await settle(rt);
    expect(treeText(rt.tree)).not.toContain('LAYOUT_SENTINEL');
    expect(rt.tree.props.style.width).toBe('100%');
    expect(rt.tree.props.style.minWidth).toBe(0);
  });

  it('pending/error 状态占位与完整视图使用同一列宽约束', async () => {
    const { transport, rt, mount } = setup();
    mount();
    await settle(rt);
    transport.reply(0, 200, { status: 'pending' });
    await settle(rt);
    expect(treeText(rt.tree)).toContain('压缩摘要尚未补齐');
    expect(rt.tree.props.style.width).toBe('100%');
    expect(rt.tree.props.style.minWidth).toBe(0);
  });

  it('卸载：abort 在途、清掉待发去抖 timer；迟到响应不再 setState', async () => {
    const { transport, timers, rt, mount } = setup();
    mount('s1', makeView('HINT_0_SENTINEL'));
    await settle(rt);
    transport.reply(0, 200, { status: 'ready', view: makeView('READY_BEFORE_UNMOUNT') });
    await settle(rt);

    rt.setHint(makeView('HINT_AFTER_READY'));
    await settle(rt);
    expect(timers.size).toBe(1);
    rt.unmount();
    expect(timers.size).toBe(0);
    timers.advance(500);
    await settle(rt);
    expect(transport.calls).toHaveLength(1);
    expect(rt.updatesAfterUnmount).toBe(0);
  });

  it('卸载时仍有在途请求：abort 信号置位，.clear 迟到响应不触发 setState', async () => {
    const { transport, rt, mount } = setup();
    mount('s1', undefined);
    await settle(rt);
    expect(transport.calls).toHaveLength(1);
    rt.unmount();
    expect(transport.calls[0].init.signal.aborted).toBe(true);
    transport.reply(0, 200, { status: 'ready', view: makeView('LATE_AFTER_UNMOUNT') });
    await settle(rt);
    expect(rt.updatesAfterUnmount).toBe(0);
    expect(treeText(rt.tree)).not.toContain('LATE_AFTER_UNMOUNT');
  });
});

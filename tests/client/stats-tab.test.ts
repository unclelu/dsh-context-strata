/**
 * 全局压缩统计页签契约（真实 client.js 经 vm 载入）：
 * - 纯展示函数区分 NULL 与真零、混合计量版本只说明口径；
 * - 控制器只在进入时读取一次，不轮询、不订阅事件流、不随可见性自动重读；
 * - 手动刷新单飞、过期响应丢弃、错误保留旧快照、游标失效重置；
 * - React 页签首屏不显示逐笔「补齐中」，不调用旧 /view；不可用可重试；已有结果刷新不闪。
 */
import * as vm from 'node:vm';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openStore } from '../../src/store/store-client.js';
import { IndexRepository, type FactCandidate } from '../../src/store/index-repository.js';
import { StatsReadService } from '../../src/stats/read-service.js';
import { StatsInvalidationHub } from '../../src/host/stats-events.js';
import { registerStatsRoutes } from '../../src/host/stats-route.js';
import type { StatsFetchRouteLike } from '../../src/host/route-common.js';

const source = readFileSync('client.js', 'utf8');
const chunkSources: Record<string, string> = {
  'client.format.js': readFileSync('client.format.js', 'utf8'),
  'client.controller.js': readFileSync('client.controller.js', 'utf8'),
  'client.view.js': readFileSync('client.view.js', 'utf8'),
};

function loadPlugin(env: any, timers?: ReturnType<typeof makeTimers>, slotsOpts: any = {}) {
  const rt = makeReactRuntime();
  let component: any;
  const registrations: any[] = [];
  // 声明驱动 fake slots：默认声明 conversation.view、main 与 sidebar.panellist（双门可过）；
  // 用例可传 declared 精确控制（缺省即全声明）。
  const declared = new Set<string>(slotsOpts.declared ?? ['conversation.view', 'main', 'sidebar.panellist']);
  const orderLog: string[] = slotsOpts.log ?? [];
  const subscriptions: { name: string; fn: () => void }[] = [];
  const cleanups: (() => void)[] = [];
  const mainEntries: any[] = slotsOpts.mainEntries ?? [];
  const fakeLayout: any = {
    panelInfo: { getSnapshot: () => ({ activePanelId: slotsOpts.layout?.activePanelId ?? null }) },
    selectPanel(panelId: string | null) {
      orderLog.push('selectPanel:' + String(panelId));
      if (slotsOpts.layout?.throws) throw new Error('layout.selectPanel: main panel is not registered');
    },
  };
  const slotsFake: any = {
    inject(name: string, callback: () => any) {
      if (!declared.has(name)) return () => {};
      // 镜像 rc.4 宿主 registry 语义：inject 回调抛错即该门永久停用、不冒泡污染宿主事务。
      let dispose: any;
      try { dispose = callback(); } catch { return () => {}; }
      return () => {
        orderLog.push('gate-dispose:' + name);
        if (typeof dispose === 'function') dispose();
      };
    },
    register(options: any, target: any) {
      if (slotsOpts.failRegister === options.name) throw new Error('register failed: ' + options.name);
      const registration: any = { ...options, target, disposed: false };
      registrations.push(registration);
      if (options.name === 'conversation.view') component = target;
      return () => { registration.disposed = true; };
    },
    spec(name: string) { return declared.has(name) ? { kind: 'list', scope: 'root' } : undefined; },
    entries(name: string) { return name === 'main' ? mainEntries : []; },
    subscribe(name: string, fn: () => void) {
      const sub = { name, fn };
      subscriptions.push(sub);
      return () => {
        const index = subscriptions.indexOf(sub);
        if (index >= 0) subscriptions.splice(index, 1);
      };
    },
  };
  const sandbox: any = {
    console,
    URL,
    AbortController,
    TextDecoder,
    TextEncoder,
    setTimeout: timers ? timers.setTimeout : setTimeout,
    clearTimeout: timers ? timers.clearTimeout : clearTimeout,
    document: { baseURI: 'http://127.0.0.1:3080/', visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    ...env,
    // 注册表语义（镜像 rc.4 宿主）：load 按 chunk 文件名收集注册（无 chunk 字段为入口），
    // require 对 './client.<name>.js' 物化对应 chunk factory 单次缓存，对 'react' 返回假 React。
    __ModuleLoader__: {
      load(def: any) {
        const key = def.chunk ?? '';
        if (registry.has(key)) throw new Error(`duplicate factory registration for "${key || def.id}"`);
        registry.set(key, def);
      },
    },
  };
  const registry = new Map<string, any>();
  const materialized = new Map<string, any>();
  // deps 闭包到达集（镜像宿主 arriveChunks）：入口 deps 递归展开到的 chunk 才算
  // 已到达；未在 deps 中声明的 chunk 同步 require 必须抛错，与真机一致。
  const arrived = new Set<string>();
  const requireShim = (name: string) => {
    if (name === 'react') return rt.React;
    const chunkName = name.startsWith('./') ? name.slice(2) : name;
    if (!registry.has(chunkName)) throw new Error(`require of unregistered chunk: ${name}`);
    if (!arrived.has(chunkName)) throw new Error(`require of chunk not declared in deps closure: ${name}`);
    if (!materialized.has(chunkName)) materialized.set(chunkName, registry.get(chunkName).factory(requireShim));
    return materialized.get(chunkName);
  };
  const context = vm.createContext(sandbox);
  context.window = context;
  vm.runInContext(source, context, { filename: 'client.js' });
  for (const [fileName, chunkSource] of Object.entries(chunkSources)) {
    vm.runInContext(chunkSource, context, { filename: fileName });
  }
  // 到达计算：自入口注册 deps 出发递归展开；磁盘上每个 chunk 都必须在闭包内，
  // 否则即 deps 声明缺失（真机 arriveChunks 不会拉该 chunk，同步 require 抛错）。
  const depQueue: string[] = [...(registry.get('')?.deps ?? [])];
  while (depQueue.length > 0) {
    const rawName = depQueue.pop()!;
    const chunkName = rawName.startsWith('./') ? rawName.slice(2) : rawName;
    if (arrived.has(chunkName)) continue;
    if (!registry.has(chunkName)) throw new Error(`deps chunk not registered: ${chunkName}`);
    arrived.add(chunkName);
    depQueue.push(...(registry.get(chunkName).deps ?? []));
  }
  for (const chunkName of Object.keys(chunkSources)) {
    if (!arrived.has(chunkName)) throw new Error(`chunk not declared in deps closure: ${chunkName}`);
  }
  const plugin = registry.get('').factory(requireShim);
  plugin.apply({
    slots: slotsFake,
    effect(fn: () => any) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return typeof cleanup === 'function' ? cleanup : () => {};
    },
    inject(deps: string[], callback: (child: any) => void) {
      if (slotsOpts.layout !== 'off' && deps.includes('layout')) {
        callback({ layout: fakeLayout, slots: slotsFake });
      }
      return () => {};
    },
  });
  return {
    plugin, rt, component, registrations, sandbox, slotsFake, cleanups, fakeLayout, orderLog,
    notifySlots(name: string) { for (const sub of [...subscriptions]) if (sub.name === name) sub.fn(); },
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
    clearTimeout(id: number) { pending.delete(id); },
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
    get size() { return pending.size; },
  };
}

/** 极简 hooks 运行时，仅用于挂载真实页签组件并驱动重渲染。 */
function makeReactRuntime() {
  const rt: any = { hooks: [], cursor: 0, pending: [], dirty: false, mounted: false, updatesAfterUnmount: 0, tree: null };
  const schedule = () => {
    if (!rt.mounted) { rt.updatesAfterUnmount += 1; return; }
    rt.dirty = true;
  };
  const effect = (effectFn: () => any, deps: any[] | undefined) => {
    const index = rt.cursor++;
    let slot = rt.hooks[index];
    if (slot === undefined) { slot = { deps: undefined, cleanup: undefined }; rt.hooks[index] = slot; }
    const prev = slot.deps;
    const changed = prev === undefined || deps === undefined || deps.length !== prev.length
      || deps.some((dep: any, i: number) => !Object.is(dep, prev[i]));
    if (changed) { slot.deps = deps; rt.pending.push({ slot, effectFn }); }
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
      if (rt.hooks[index] === undefined) rt.hooks[index] = { value: typeof initial === 'function' ? initial() : initial };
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
    useEffect: effect,
    useLayoutEffect: effect,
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
    rt.Component = Component; rt.props = props; rt.hooks = []; rt.mounted = true;
    rt.updatesAfterUnmount = 0; rt.render();
  };
  rt.unmount = () => {
    rt.mounted = false;
    for (const slot of rt.hooks) {
      if (typeof slot?.cleanup === 'function') { slot.cleanup(); slot.cleanup = undefined; }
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
    if (rt.dirty) { rt.render(); stable = 0; }
    else { stable += 1; if (stable >= 2) return; }
  }
  throw new Error('client test runtime did not settle');
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve));
}

function treeText(node: any): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(treeText).join('');
  return treeText(node.props?.children);
}

function findButtons(node: any, out: any[] = []): any[] {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const child of node) findButtons(child, out); return out; }
  if (node.type === 'button') out.push(node);
  findButtons(node.props?.children, out);
  return out;
}

function findRoleButtons(node: any, out: any[] = []): any[] {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const child of node) findRoleButtons(child, out); return out; }
  if (node.props?.role === 'button' && typeof node.props.onClick === 'function') out.push(node);
  findRoleButtons(node.props?.children, out);
  return out;
}

function findByClass(node: any, className: string, out: any[] = []): any[] {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const child of node) findByClass(child, className, out);
    return out;
  }
  const classes = typeof node.props?.className === 'string' ? node.props.className.split(/\s+/) : [];
  if (classes.includes(className)) out.push(node);
  findByClass(node.props?.children, className, out);
  return out;
}

// ---------------------------------------------------------------- 数据夹具

function rollup(overrides: any = {}) {
  return {
    coveredCount: 2, pendingCount: 1, failedCount: 1, unavailableCount: 1,
    compressCount: 2, computableCount: 2, incompleteCount: 0,
    grossSum: 3000, summarySum: 400, netSum: 2600,
    lastCompletedAt: '2026-12-17T08:00:00.000Z', lastUpdated: '2026-12-17T08:00:01.000Z',
    ...overrides,
  };
}

function progress(overrides: any = {}) {
  return { coveredCount: 2, pendingCount: 1, failedCount: 1, unavailableCount: 1, ...overrides };
}

function session(sessionId: string, name: string, overrides: any = {}) {
  return {
    sessionId, name, compressCount: 1, computableCount: 1, incompleteCount: 0,
    grossSum: 1000, summarySum: 200, netSum: 800,
    lastCompletedAt: '2026-12-17T07:00:00.000Z', meterVersions: [1],
    ...overrides,
  };
}

function pagePayload(overrides: any = {}) {
  return {
    contractVersion: 1, status: 'ok', kind: 'page', availability: 'ready', dataVersion: 'dv1',
    observedAt: '2026-12-17T08:00:01.000Z', unavailable: null, meterVersions: [1],
    rollup: rollup(), progress: progress(),
    sessions: [session('s1', '会话一'), session('s2', '会话二', { netSum: 0 })],
    nextSessionsCursor: 'next-1',
    ...overrides,
  };
}

function fact(sessionId: string, compactionId: string, overrides: any = {}) {
  return {
    sessionId, compactionId, kind: 'compress', startSeq: 1, endSeq: 3,
    completedAt: '2026-12-17T07:00:00.000Z', recordedAt: '2026-12-17T07:00:01.000Z',
    grossTokens: 1000, summaryTokens: 200, netTokens: 800, meterVersion: 1,
    ...overrides,
  };
}

function factsPayload(facts: any[], overrides: any = {}) {
  return {
    contractVersion: 1, status: 'ok', kind: 'facts', availability: 'ready', dataVersion: 'dv1',
    observedAt: '2026-12-17T08:00:01.000Z', unavailable: null, facts,
    nextCursor: null, ...overrides,
  };
}

function sessionsPayload(sessions: any[], overrides: any = {}) {
  return {
    contractVersion: 1, status: 'ok', kind: 'sessions', availability: 'ready', dataVersion: 'dv1',
    observedAt: '2026-12-17T08:00:01.000Z', unavailable: null, sessions,
    nextCursor: null, ...overrides,
  };
}

function makeTransport() {
  const transport: any = {
    calls: [] as any[], eventCalls: 0, eventOpener: null as any,
    read(req: any, opts: any) {
      return new Promise((resolve, reject) => { transport.calls.push({ req, opts, resolve, reject }); });
    },
    openEvents(opts: any) {
      transport.eventCalls += 1;
      return new Promise((resolve, reject) => { transport.eventOpener = { opts, resolve, reject }; });
    },
    of(kind: string) { return transport.calls.filter((call: any) => call.req.kind === kind); },
  };
  return transport;
}

function startController(overrides: any = {}) {
  const transport = overrides.transport || makeTransport();
  const timers = makeTimers();
  const plugins = loadPlugin({ document: { baseURI: 'http://127.0.0.1:3080/', visibilityState: 'visible' } }, timers);
  const test = plugins.plugin.__strataTest;
  let latest: any;
  const controller = test.createStatsController(transport, (state: any) => { latest = state; }, {
    ...overrides.options,
  });
  return { transport, timers, test, controller, latest: () => latest, plugins };
}

describe('统计页签纯函数', () => {
  it('NULL 与真零分开，token 紧凑格式与 UTC 时间稳定', () => {
    const t = loadPlugin({}).plugin.__strataTest;
    expect(t.fmtTokens(null)).toBe('无可计算值');
    expect(t.fmtTokens(undefined)).toBe('无可计算值');
    expect(t.fmtTokens(0)).toBe('0');
    expect(t.fmtTokens(999)).toBe('999');
    expect(t.fmtTokens(1234)).toBe('1.2k');
    expect(t.fmtTokens(-1500)).toBe('-1.5k');
    expect(t.fmtTokens(1_234_567)).toBe('1.2m');
    expect(t.fmtTime(null)).toBe('暂无');
    expect(t.fmtTime('bad')).toBe('时间格式异常');
    expect(t.fmtTime('2026-12-17T08:09:10.000Z')).toBe('2026-12-17 08:09:10 UTC');
    expect(t.fmtTime(Date.UTC(2026, 11, 17, 8, 9, 10))).toBe('2026-12-17 08:09:10 UTC');
    expect(t.fmtTime(0)).toBe('1970-01-01 00:00:00 UTC');
    expect(t.fmtTime(-1)).toBe('时间格式异常');
    expect(t.fmtTime(1.5)).toBe('时间格式异常');
    expect(t.fmtTime(Number.NaN)).toBe('时间格式异常');
  });

  it('覆盖口径区分已提交合计与首次建立进度；混合计量版本旁注不可混比', () => {
    const t = loadPlugin({}).plugin.__strataTest;
    const ready = t.formatCoverage(rollup(), progress(), 'ready');
    expect(ready).toContain('合计为库中已提交的估算');
    expect(ready).toContain('已覆盖 2 / 4 个可核对会话');
    expect(ready).toContain('1 个待核对、1 个读取失败');
    expect(ready).toContain('1 个留存历史的源日志当前不可用');
    const init = t.formatCoverage(null, progress({ coveredCount: 0, pendingCount: 2, failedCount: 1, unavailableCount: 0 }), 'initializing');
    expect(init).toContain('正在读取会话');
    expect(init).toContain('已发现 3 个可核对会话');
    expect(init).not.toContain('已覆盖');
    expect(t.formatCoverage(null, { coveredCount: 0, pendingCount: 0, failedCount: 0, unavailableCount: 2 }, 'initializing'))
      .toContain('尚未发现可核对的会话');
    expect(t.meterVersionNote([1])).toBe('计量版本：v1');
    expect(t.meterVersionNote([1, 2])).toContain('混合口径');
    expect(t.meterVersionNote([1, 2])).toContain('不可直接混比');
  });

  it('趋势按完成日聚合，空净额与真零分开，非法时间归入未知日期', () => {
    const t = loadPlugin({}).plugin.__strataTest;
    const days = t.groupFactsByDay([
      fact('s1', 'c1', { netTokens: 0, grossTokens: 100, summaryTokens: 100 }),
      fact('s1', 'c2', { netTokens: null, grossTokens: 100, summaryTokens: null }),
      fact('s1', 'c3', { completedAt: 'bad', netTokens: 50 }),
      fact('s1', 'c4', { completedAt: Date.UTC(2026, 11, 16, 23, 59, 59), netTokens: 7 }),
    ]);
    expect(days).toHaveLength(3);
    expect(days[0].day).toBe('2026-12-16');
    expect(days[0].netSum).toBe(7);
    expect(days[1].day).toBe('2026-12-17');
    expect(days[1].count).toBe(2);
    expect(days[1].netSum).toBe(0);
    expect(days[2].day).toBe('未知日期');
  });
});

describe('统计传输契约', () => {
  it('只暴露 POST 统计读取；发送契约版本、kind 与 limit；错误保留 code', async () => {
    const posts: any[] = [];
    let getInit: any;
    const transport = loadPlugin({
      __DSH_TRANSPORT__: {
        fetch(url: string, init: any) {
          if (init.method !== 'POST') { getInit = { url, init }; throw new Error('unexpected method'); }
          posts.push({ url, init });
          if (posts.length === 1) return Promise.resolve(new Response(JSON.stringify(pagePayload()), { status: 200 }));
          if (posts.length === 2) return Promise.resolve(new Response(JSON.stringify({ contractVersion: 1, status: 'error', error: { code: 'cursor-invalid', message: '游标失效', retryable: false } }), { status: 409 }));
          return Promise.resolve(new Response(JSON.stringify(pagePayload({ kind: 'sessions' })), { status: 200 }));
        },
      },
    }).plugin.__strataTest.createStatsTransport(undefined);
    const ok = await transport.read({ kind: 'page', limit: 20 }, {});
    expect(ok.kind).toBe('page');
    expect(posts[0].url).toBe('http://127.0.0.1:3080/api/context-strata/stats');
    expect(JSON.parse(posts[0].init.body)).toEqual({ contractVersion: 1, kind: 'page', limit: 20 });
    await expect(transport.read({ kind: 'sessions', cursor: 'bad' }, {})).rejects.toMatchObject({ name: 'StatsReadError', code: 'cursor-invalid', retryable: false });
    await expect(transport.read({ kind: 'page' }, {})).rejects.toMatchObject({ name: 'StatsReadError', code: 'bad-response' });
    expect(Object.keys(transport)).toEqual(['read', 'writeSettings', 'writeCompression', 'runMaintenance']);
    expect(getInit).toBeUndefined();
  });

  it('摘要响应逐字段校验状态、正文、原因与可重试标志', async () => {
    const replies: any[] = [];
    const transport = loadPlugin({
      __DSH_TRANSPORT__: {
        fetch(_url: string, init: any) {
          expect(JSON.parse(init.body)).toEqual({
            contractVersion: 1, kind: 'summary', sessionId: 's1', compactionId: 'c1',
          });
          return Promise.resolve(new Response(JSON.stringify(replies.shift()), { status: 200 }));
        },
      },
    }).plugin.__strataTest.createStatsTransport(undefined);
    const request = { kind: 'summary', sessionId: 's1', compactionId: 'c1' };
    const envelope = (summary: any) => ({
      contractVersion: 1, status: 'ok', kind: 'summary', summary,
    });
    replies.push(envelope({ state: 'available', text: '当时正文', message: null, retryable: false }));
    await expect(transport.read(request, {})).resolves.toMatchObject({
      kind: 'summary', summary: { state: 'available', text: '当时正文' },
    });
    replies.push(envelope({ state: 'missing', text: null, message: '日志已移除', retryable: false }));
    await expect(transport.read(request, {})).resolves.toMatchObject({
      summary: { state: 'missing', message: '日志已移除', retryable: false },
    });

    for (const bad of [
      envelope({ state: 'available', text: '', message: null, retryable: false }),
      envelope({ state: 'available', text: '正文', message: '矛盾', retryable: false }),
      envelope({ state: 'available', text: '正文', message: null, retryable: true }),
      envelope({ state: 'missing', text: '不应带正文', message: '原因', retryable: false }),
      envelope({ state: 'unavailable', text: null, message: '', retryable: true }),
      envelope({ state: 'unavailable', text: null, message: '原因', retryable: 'yes' }),
      envelope(null),
    ]) {
      replies.push(bad);
      await expect(transport.read(request, {})).rejects.toMatchObject({
        name: 'StatsReadError', code: 'bad-response',
      });
    }
  });
});

describe('统计控制器', () => {
  it('首次建立只显示进度；进入只读一次，手动刷新后 ready 才出现数字', async () => {
    const { transport, controller, latest, timers } = startController();
    controller.start();
    await flush();
    expect(latest().loading).toBe(true);
    expect(latest().page).toBeNull();
    expect(transport.of('page')).toHaveLength(1);
    transport.of('page')[0].resolve({
      contractVersion: 1, status: 'ok', kind: 'page', availability: 'initializing', dataVersion: null,
      observedAt: '2026-12-17T08:00:00.000Z', unavailable: null, meterVersions: [], progress: progress({ coveredCount: 0, pendingCount: 2, failedCount: 1 }),
    });
    await flush();
    expect(latest().availability).toBe('initializing');
    expect(latest().page).toBeNull();
    expect(latest().progress.pendingCount).toBe(2);
    expect(transport.of('facts')).toHaveLength(0);

    timers.advance(120_000);
    await flush();
    expect(transport.of('page')).toHaveLength(1);
    expect(transport.eventCalls).toBe(0);

    controller.retry();
    await flush();
    expect(transport.of('page')).toHaveLength(2);
    transport.of('page')[1].resolve(pagePayload({ dataVersion: 'dv1' }));
    await flush();
    expect(latest().availability).toBe('ready');
    expect(latest().page.rollup.netSum).toBe(2600);
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['s1', 's2']);
    expect(transport.of('facts')).toHaveLength(1);
    expect(transport.of('facts')[0].req.sessionId).toBeUndefined();
    expect(transport.of('facts').filter((call: any) => call.req.sessionId)).toHaveLength(0);
    expect(transport.eventCalls).toBe(0);
    controller.stop();
  });

  it('重复 start 不重复读取；刷新单飞时在途再点不排队，过期自动行为不再存在', async () => {
    const { transport, controller, timers } = startController();
    controller.start();
    controller.start();
    await flush();
    expect(transport.of('page')).toHaveLength(1);
    controller.retry();
    await flush();
    expect(transport.of('page')).toHaveLength(1);
    timers.advance(120_000);
    await flush();
    expect(transport.of('page')).toHaveLength(1);
    expect(transport.eventCalls).toBe(0);

    transport.of('page')[0].resolve(pagePayload());
    await flush();
    controller.retry();
    await flush();
    expect(transport.of('page')).toHaveLength(2);
    controller.retry();
    await flush();
    expect(transport.of('page')).toHaveLength(2);
    transport.of('page')[1].resolve(pagePayload());
    await flush();
    timers.advance(120_000);
    await flush();
    expect(transport.of('page')).toHaveLength(2);
    expect(transport.eventCalls).toBe(0);
    controller.stop();
  });

  it('刷新失败保留旧快照、数字与明细；重试成功才替换并重载榜、趋势和明细', async () => {
    const { transport, controller, latest } = startController();
    controller.start();
    await flush();
    transport.of('page')[0].resolve(pagePayload());
    await flush();
    controller.selectSession('s1');
    await flush();
    const selectedFacts = transport.of('facts').filter((call: any) => call.req.sessionId === 's1');
    expect(selectedFacts).toHaveLength(1);
    selectedFacts[0].resolve(factsPayload([fact('s1', 'c1')]));
    await flush();
    expect(latest().facts.rows).toHaveLength(1);

    controller.retry();
    await flush();
    expect(transport.of('page')).toHaveLength(2);
    const err = new Error('临时不可用');
    (err as any).code = 'unavailable';
    transport.of('page')[1].reject(err);
    await flush();
    expect(latest().page.dataVersion).toBe('dv1');
    expect(latest().page.rollup.netSum).toBe(2600);
    expect(latest().refreshError.message).toBe('临时不可用');
    expect(latest().sessions).toHaveLength(2);
    expect(latest().facts.rows).toHaveLength(1);
    expect(latest().checking).toBe(false);

    controller.retry();
    await flush();
    expect(transport.of('page')).toHaveLength(3);
    transport.of('page')[2].resolve(pagePayload({
      dataVersion: 'dv2',
      rollup: rollup({ netSum: 4200 }),
      sessions: [session('s3', '新版会话')],
      nextSessionsCursor: null,
    }));
    await flush();
    expect(latest().page.rollup.netSum).toBe(4200);
    expect(latest().refreshError).toBeNull();
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['s3']);
    expect(transport.of('sessions')).toHaveLength(1);
    expect(transport.of('facts').filter((call: any) => call.req.sessionId)).toHaveLength(2);
    expect(transport.of('facts').filter((call: any) => call.req.sessionId === undefined)).toHaveLength(2);
    controller.stop();
  });

  it('库不可用时无旧结果就显示原因，手动重试成功后进入 ready', async () => {
    const { transport, controller, latest } = startController();
    controller.start();
    await flush();
    transport.of('page')[0].resolve({
      contractVersion: 1, status: 'ok', kind: 'page', availability: 'unavailable', dataVersion: null,
      observedAt: '2026-12-17T08:00:00.000Z', unavailable: { code: 'unavailable', message: '数据库被占用', retryable: true },
    });
    await flush();
    expect(latest().page).toBeNull();
    expect(latest().availability).toBe('unavailable');
    expect(latest().unavailable.message).toBe('数据库被占用');
    controller.retry();
    await flush();
    expect(transport.of('page')).toHaveLength(2);
    transport.of('page')[1].resolve(pagePayload());
    await flush();
    expect(latest().availability).toBe('ready');
    controller.stop();
  });

  it('切排序取消旧请求；过期响应不覆盖新排序结果', async () => {
    const { transport, controller, latest } = startController();
    controller.start();
    await flush();
    transport.of('page')[0].resolve(pagePayload());
    await flush();
    controller.setSort('count');
    controller.setSort('recent');
    await flush();
    const list = transport.of('sessions');
    expect(list).toHaveLength(2);
    expect(list[0].opts.signal.aborted).toBe(true);
    expect(list[1].req.sort).toBe('recent');
    list[1].resolve(sessionsPayload([session('recent', '最近会话')]));
    await flush();
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['recent']);
    list[0].resolve(sessionsPayload([session('stale', '过期会话')]));
    await flush();
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['recent']);
    controller.stop();
  });

  it('游标失效时回到第一页重新取，不把两页拼接', async () => {
    const { transport, controller, latest } = startController();
    controller.start();
    await flush();
    transport.of('page')[0].resolve(pagePayload());
    await flush();
    controller.loadMoreSessions();
    await flush();
    expect(transport.of('sessions')[0].req.cursor).toBe('next-1');
    const err = new Error('游标失效');
    (err as any).code = 'cursor-invalid';
    transport.of('sessions')[0].reject(err);
    await flush();
    const list = transport.of('sessions');
    expect(list).toHaveLength(2);
    expect(list[1].req.cursor).toBeUndefined();
    list[1].resolve(sessionsPayload([session('fresh', '重取第一页')]));
    await flush();
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['fresh']);
    expect(latest().nextSessionsCursor).toBeNull();
    controller.stop();
  });

  it('隐藏与重新可见不自动重读、不建定时器、不连接事件流；手动刷新仍可用', async () => {
    const { transport, controller, timers, plugins } = startController();
    plugins.sandbox.document.visibilityState = 'hidden';
    expect(typeof controller.visibilityChanged).toBe('undefined');
    controller.start();
    await flush();
    expect(transport.of('page')).toHaveLength(1);
    expect(transport.eventCalls).toBe(0);
    transport.of('page')[0].resolve(pagePayload());
    await flush();
    timers.advance(120_000);
    await flush();
    expect(transport.of('page')).toHaveLength(1);
    plugins.sandbox.document.visibilityState = 'visible';
    timers.advance(120_000);
    await flush();
    expect(transport.of('page')).toHaveLength(1);
    expect(transport.eventCalls).toBe(0);
    expect(timers.size).toBe(0);
    controller.retry();
    await flush();
    expect(transport.of('page')).toHaveLength(2);
    controller.stop();
  });

  it('手动同版本刷新只更新概览，不截断已加载的多页会话榜与游标', async () => {
    const { transport, controller, latest } = startController();
    controller.start();
    await flush();
    transport.of('page')[0].resolve(pagePayload());
    await flush();
    controller.loadMoreSessions();
    await flush();
    expect(transport.of('sessions')[0].req.cursor).toBe('next-1');
    transport.of('sessions')[0].resolve(sessionsPayload([session('s3', '会话三')], { nextCursor: 'next-2' }));
    await flush();
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['s1', 's2', 's3']);
    expect(latest().nextSessionsCursor).toBe('next-2');

    controller.retry();
    await flush();
    expect(transport.of('page')).toHaveLength(2);
    expect(latest().page.rollup.netSum).toBe(2600);
    expect(latest().checking).toBe(true);
    transport.of('page')[1].resolve(pagePayload());
    await flush();
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['s1', 's2', 's3']);
    expect(latest().nextSessionsCursor).toBe('next-2');
    expect(transport.of('sessions')).toHaveLength(1);
    expect(transport.of('facts').filter((call: any) => call.req.sessionId)).toHaveLength(0);
    controller.stop();
  });

  it('同版本刷新与在途加载更多并发时保留加载标志，只追加不跳页', async () => {
    const { transport, controller, latest } = startController();
    controller.start();
    await flush();
    transport.of('page')[0].resolve(pagePayload());
    await flush();
    controller.loadMoreSessions();
    await flush();
    controller.retry();
    await flush();
    transport.of('page')[1].resolve(pagePayload());
    await flush();
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['s1', 's2']);
    expect(latest().sessionsLoading).toBe(true);
    expect(latest().nextSessionsCursor).toBe('next-1');
    transport.of('sessions')[0].resolve(sessionsPayload([session('s3', '会话三')], { nextCursor: 'next-2' }));
    await flush();
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['s1', 's2', 's3']);
    expect(latest().sessionsLoading).toBe(false);
    expect(latest().nextSessionsCursor).toBe('next-2');
    controller.stop();
  });

  it('手动刷新发现版本变化时作废旧游标页，不能用旧响应拼到新第一页后', async () => {
    const { transport, controller, latest } = startController();
    controller.start();
    await flush();
    transport.of('page')[0].resolve(pagePayload());
    await flush();
    controller.loadMoreSessions();
    await flush();
    const oldMore = transport.of('sessions')[0];
    controller.retry();
    await flush();
    transport.of('page')[1].resolve(pagePayload({
      dataVersion: 'dv2', sessions: [session('fresh', '新版会话')], nextSessionsCursor: 'dv2-next',
    }));
    await flush();
    expect(oldMore.opts.signal.aborted).toBe(true);
    expect(transport.of('sessions')).toHaveLength(2);
    expect(transport.of('sessions')[1].req.cursor).toBeUndefined();
    oldMore.resolve(sessionsPayload([session('stale', '旧游标页')]));
    await flush();
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['fresh']);
    transport.of('sessions')[1].resolve(sessionsPayload([session('fresh', '新版会话')], { dataVersion: 'dv2' }));
    await flush();
    expect(latest().sessions.map((row: any) => row.sessionId)).toEqual(['fresh']);
    expect(latest().nextSessionsCursor).toBeNull();
    controller.stop();
  });

  it('游标失效后立即丢弃旧行与旧游标，重置失败也不会继续拿失效游标翻页', async () => {
    const { transport, controller, latest } = startController();
    controller.start();
    await flush();
    transport.of('page')[0].resolve(pagePayload());
    await flush();
    controller.loadMoreSessions();
    await flush();
    const stale = new Error('游标失效');
    (stale as any).code = 'cursor-invalid';
    transport.of('sessions')[0].reject(stale);
    await flush();
    expect(latest().sessions).toEqual([]);
    expect(latest().nextSessionsCursor).toBeNull();
    expect(transport.of('sessions')[1].req.cursor).toBeUndefined();
    transport.of('sessions')[1].reject(new Error('数据库正忙'));
    await flush();
    expect(latest().sessions).toEqual([]);
    expect(latest().nextSessionsCursor).toBeNull();
    expect(latest().sessionsLoading).toBe(false);
    expect(latest().sessionsError).toContain('数据库正忙');
    controller.stop();
  });
});


// ---------------------------------------------------------------- React UI

function makeUiTransport() {
  const calls: any[] = [];
  return {
    calls,
    fetch(url: string, init: any) {
      if (init.method === 'GET') return Promise.resolve(new Response(null, { status: 404 }));
      const body = JSON.parse(init.body);
      return new Promise((resolve, reject) => { calls.push({ url, init, body, resolve, reject }); });
    },
    of(kind: string) { return calls.filter((call) => call.body.kind === kind); },
  };
}

function reply(call: any, payload: any, status = 200) {
  call.resolve(new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } }));
}

function setupUi(opts: any = {}) {
  const transport = makeUiTransport();
  const timers = opts.timers as ReturnType<typeof makeTimers> | undefined;
  const loaded = loadPlugin({ __DSH_TRANSPORT__: transport }, timers, opts.slots ?? {});
  const { rt, component, registrations, plugin } = loaded;
  return {
    ...loaded,
    transport, rt, component, registrations, plugin,
    timers,
    mount(extraProps: any = {}) {
      const registration = registrations.find((entry) => entry.name === 'conversation.view');
      const injected = registration && typeof registration.inject === 'function' ? registration.inject() : {};
      rt.mount(component, { sessionId: 's1', ...injected, ...extraProps });
    },
    mountGlobal(extraProps: any = {}) {
      const registration = registrations.find((entry) => entry.name === 'main');
      if (!registration) throw new Error('main 槽未注册（gate 未过或实现缺失）');
      const injected = typeof registration.inject === 'function' ? registration.inject() : {};
      rt.mount(registration.target, { ...injected, ...extraProps });
    },
  };
}

function findInputs(node: any, out: any[] = []): any[] {
  if (node === null || node === undefined || typeof node !== 'object') return out;
  if (Array.isArray(node)) { for (const child of node) findInputs(child, out); return out; }
  if (node.type === 'input') out.push(node);
  findInputs(node.props?.children, out);
  return out;
}

describe('统计工作台双栏布局', () => {
  const css = (chunkSources['client.view.js'].match(/const STATS_CSS = `([\s\S]*?)`;/) || [])[1] || '';
  const rule = (selector: string) => {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = css.match(new RegExp(escaped + '\\s*\\{([^}]*)\\}'));
    return match ? match[1] : '';
  };

  it('宽屏两栏共享视口限高并各自滚动，左榜不再把共同底边撑到详情下方', () => {
    expect(rule('.strata-workspace')).toContain('align-items: stretch');
    const panels = rule('.strata-board, .strata-detail');
    expect(panels).toContain('max-height: calc(100vh - 32px)');
    expect(panels).toContain('position: sticky');
    expect(panels).toContain('top: 0');
    expect(panels).toContain('overflow-y: auto');
    expect(rule('.strata-board')).toContain('overflow-x: hidden');
    expect(rule('.strata-session-list')).toContain('padding: 0 8px 8px');
  });

  it('窄屏原地展开时解除双栏限高与粘滞，不把详情困在内部滚动框里', () => {
    const narrow = css.slice(css.indexOf('@container (max-width: 860px)'));
    expect(narrow).toMatch(/\.strata-board\s*\{[^}]*position: static/);
    expect(narrow).toMatch(/\.strata-board\s*\{[^}]*max-height: none/);
    expect(narrow).toMatch(/\.strata-board\s*\{[^}]*overflow: visible/);
  });
});

describe('全局统计页签 UI', () => {
  it('首屏默认文字是读取中而非「补齐中」；只 POST 统计路由，不调用旧 /view', async () => {
    const { transport, rt, mountGlobal, registrations } = setupUi();
    expect(registrations[0]).toMatchObject({ id: 'strata-compression', order: 25 });
    expect(registrations[0].label()).toBe('压缩统计');
    mountGlobal();
    await settle(rt);
    expect(treeText(rt.tree)).toContain('尚无已统计结果，正在读取会话');
    expect(treeText(rt.tree)).not.toContain('补齐中');
    expect(transport.calls.every((call) => call.url === 'http://127.0.0.1:3080/api/context-strata/stats')).toBe(true);
    expect(transport.calls.every((call) => call.url.includes('/view') === false)).toBe(true);
    reply(transport.of('page')[0], {
      contractVersion: 1, status: 'ok', kind: 'page', availability: 'initializing', dataVersion: null,
      observedAt: '2026-12-17T08:00:00.000Z', unavailable: null, meterVersions: [],
      progress: { coveredCount: 1, pendingCount: 2, failedCount: 0, unavailableCount: 0 },
    });
    await settle(rt);
    const text = treeText(rt.tree);
    expect(text).toContain('已发现 3 个可核对会话');
    expect(text).toContain('已完成 1 个');
    expect(text).not.toContain('已覆盖');
    expect(rt.tree.props.className).toContain('strata-stats-root');
    rt.unmount();
  });

  it('ready 渲染概览、NULL/零、覆盖口径、混合计量旁注、会话榜、趋势与选中明细', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    reply(transport.of('page')[0], pagePayload({
      meterVersions: [1, 2],
      rollup: rollup({ grossSum: null, summarySum: 1234, netSum: 0 }),
      sessions: [
        session('s1', '会话一', { netSum: null, grossSum: null, summarySum: 0, meterVersions: [1, 2] }),
        session('s2', '会话二', { netSum: 0 }),
      ],
    }));
    await settle(rt);
    // page ready 同时触发趋势与自动选中榜首的明细，两者都是 facts，但只有后者带 sessionId。
    expect(transport.of('facts').map((call: any) => call.body.sessionId)).toContain(undefined);
    expect(transport.of('facts').at(-1).body.sessionId).toBe('s1');
    reply(transport.of('facts')[0], factsPayload([
      fact('s1', 'c1', { netTokens: 0, grossTokens: 100, summaryTokens: 100 }),
      fact('s1', 'c2', { completedAt: '2026-12-16T07:00:00.000Z', netTokens: null, grossTokens: 500, summaryTokens: null }),
    ], { nextCursor: 'trend-more' }));
    await settle(rt);
    const text = treeText(rt.tree);
    expect(text).toContain('合计为库中已提交的估算');
    expect(text).toContain('已覆盖 2 / 4 个可核对会话');
    expect(text).toContain('混合口径');
    expect(text).toContain('不可直接混比');
    expect(text).toContain('更新至：2026-12-17 08:00:01 UTC');
    expect(text).toContain('2026-12-17 08:00:01 UTC');
    expect(text).toContain('压缩前估算合计—');
    expect(text).toContain('摘要估算合计1.2k');
    expect(text).toContain('累计净节省估算');
    expect(text).toContain('0tokens');
    expect(text).toContain('会话一');
    expect(text).toContain('#s1');
    expect(text).toContain('净节省—');
    expect(text).toContain('净节省0');
    expect(text).toContain('2026-12-17');
    expect(text).toContain('2026-12-16');
    expect(text).toContain('加载更多会话');
    expect(text).toContain('加载更多趋势');
    // 首快照拿到会话榜后默认选中第一行并请求明细，无需用户先点一次。
    expect(text).toContain('选中会话 · 压缩记录');
    expect(transport.of('facts').at(-1).body.sessionId).toBe('s1');
    expect(text).not.toContain('补齐中');
    expect(text).not.toContain('计量版本：v1');
    // 默认排序是「最近完成」：排序按钮组里只有它处于选中态。
    const sortButton = (label: string) => findButtons(rt.tree).find((b: any) => treeText(b) === label);
    expect(sortButton('最近完成')?.props?.['aria-pressed']).toBe('true');
    expect(sortButton('净节省')?.props?.['aria-pressed']).toBe('false');
    expect(sortButton('压缩次数')?.props?.['aria-pressed']).toBe('false');

    reply(transport.of('facts').at(-1), factsPayload([
      fact('s1', 'd1', { startSeq: 4, endSeq: 9, grossTokens: null, summaryTokens: 0, netTokens: 0 }),
    ]));
    await settle(rt);
    const next = treeText(rt.tree);
    expect(next).toContain('查看当时摘要');
    expect(next).toContain('s1');
    expect(next).toContain('#4–9');
    expect(next).toContain('压缩前 —');
    expect(next).toContain('摘要估算 0');
    expect(next).toContain('净节省 tokens0');
    expect(next).toContain('净节省占压缩前—');
    rt.unmount();
  });

  it('子代理在榜和详情使用创建标签并标明父会话；普通会话不显示父级，身份缺失仍保留统计数字', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    const parentId = 'parent-2-abcdefghijklmnop';
    reply(transport.of('page')[0], pagePayload({
      sessions: [
        session('child-1', '查找标签的子任务', {
          sessionKind: 'subagent', parentSessionId: 'p1', parentSessionName: '市场分发排查', netSum: 900,
        }),
        session('p1', '市场分发排查', {
          sessionKind: 'session', parentSessionId: null, parentSessionName: null, netSum: 800,
        }),
        session('child-2', null as any, {
          sessionKind: 'subagent', parentSessionId: parentId, parentSessionName: null, netSum: 700,
        }),
        session('child-3', null as any, {
          sessionKind: 'subagent', parentSessionId: null, parentSessionName: null, netSum: 600,
        }),
      ],
    }));
    await settle(rt);
    for (const call of transport.of('facts')) reply(call, factsPayload([]));
    await settle(rt);

    const rows = findRoleButtons(rt.tree).filter((row) => String(row.props?.['aria-label'] || '').includes('净节省'));
    const childRow = rows.find((row) => row.props['aria-label'].includes('会话 child-1'));
    const parentRow = rows.find((row) => row.props['aria-label'].includes('会话 p1'));
    const unnamedChild = rows.find((row) => row.props['aria-label'].includes('会话 child-2'));
    const orphanChild = rows.find((row) => row.props['aria-label'].includes('会话 child-3'));
    expect(childRow.props['aria-label']).toContain('查找标签的子任务，子代理 · 父会话 市场分发排查，会话 child-1');
    expect(unnamedChild.props['aria-label']).toContain('未命名子代理 · child-2，子代理 · 父会话 parent-2，会话 child-2');
    expect(orphanChild.props['aria-label']).toContain('未命名子代理 · child-3，子代理 · 父会话 未知，会话 child-3');
    expect(parentRow.props['aria-label']).toContain('市场分发排查，会话 p1');
    expect(parentRow.props['aria-label']).not.toContain('子代理');
    expect(parentRow.props['aria-label']).not.toContain('父会话');

    let detail = findByClass(rt.tree, 'strata-detail')[0];
    let detailText = treeText(detail);
    expect(detailText).toContain('选中子代理 · 压缩记录');
    expect(detailText).toContain('查找标签的子任务');
    expect(detailText).toContain('子代理 · 父会话 市场分发排查');
    expect(detailText).toContain('child-1');
    expect(detailText).toContain('净节省合计900');

    parentRow.props.onClick();
    await settle(rt);
    for (const call of transport.of('facts')) reply(call, factsPayload([]));
    await settle(rt);
    detail = findByClass(rt.tree, 'strata-detail')[0];
    detailText = treeText(detail);
    expect(detailText).toContain('选中会话 · 压缩记录');
    expect(detailText).toContain('市场分发排查');
    expect(detailText).toContain('净节省合计800');
    expect(detailText).not.toContain('子代理');
    expect(detailText).not.toContain('父会话');
    rt.unmount();
  });

  it('已有结果手动刷新失败时旧数字原样保留，只加错误提示、不闪回加载态', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    reply(transport.of('page')[0], pagePayload({ rollup: rollup({ netSum: 4321 }) }));
    await settle(rt);
    for (const call of transport.of('facts')) reply(call, factsPayload([fact('s1', 'c1', { netTokens: 4321 })]));
    await settle(rt);
    expect(treeText(rt.tree)).toContain('4.3ktokens');
    expect(treeText(rt.tree)).toContain('dsh-context-strata · 压缩统计 · 全局累计');

    const refresh = findButtons(rt.tree).find((button) => treeText(button) === '刷新');
    refresh.props.onClick();
    await settle(rt);
    let text = treeText(rt.tree);
    expect(text).toContain('正在更新…');
    expect(text).toContain('4.3ktokens');
    expect(text).not.toContain('尚无已统计结果');
    expect(transport.of('page')).toHaveLength(2);
    transport.of('page')[1].reject(new TypeError('connection reset'));
    await settle(rt);
    text = treeText(rt.tree);
    expect(text).toContain('刷新失败：统计服务暂时无法连接');
    expect(text).toContain('4.3ktokens');
    expect(text).toContain('会话一');
    expect(text).toContain('2026-12-17');
    expect(text).not.toContain('尚无已统计结果');

    const refreshAgain = findButtons(rt.tree).find((button) => treeText(button) === '刷新');
    refreshAgain.props.onClick();
    await settle(rt);
    reply(transport.of('page')[2], {
      contractVersion: 1, status: 'ok', kind: 'page', availability: 'unavailable', dataVersion: null,
      observedAt: '2026-12-17T08:05:00.000Z', unavailable: { code: 'unavailable', message: '数据库正忙', retryable: true },
    });
    await settle(rt);
    text = treeText(rt.tree);
    expect(text).toContain('统计库暂不可用：数据库正忙');
    expect(text).toContain('下方是上次成功读取的旧数据');
    expect(text).toContain('4.3ktokens');
    expect(text).toContain('会话一');
    expect(text).toContain('更新至：2026-12-17 08:00:01 UTC');
    rt.unmount();
  });

  it('库不可用显示原因与重试；点击重试重新 POST 并恢复结果', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    reply(transport.of('page')[0], {
      contractVersion: 1, status: 'error', error: { code: 'unavailable', message: '统计数据库暂时无法打开', retryable: true },
    }, 503);
    await settle(rt);
    let text = treeText(rt.tree);
    expect(text).toContain('统计库暂不可用');
    expect(text).toContain('统计数据库暂时无法打开');
    expect(text).toContain('重试读取');
    const retry = findButtons(rt.tree).find((button) => treeText(button) === '重试读取');
    retry.props.onClick();
    await settle(rt);
    expect(transport.of('page')).toHaveLength(2);
    reply(transport.of('page')[1], pagePayload());
    await settle(rt);
    text = treeText(rt.tree);
    expect(text).toContain('已提交压缩2 次');
    expect(text).toContain('会话一');
    rt.unmount();
  });

  it('按需展开当时摘要、收起后迟到的结果不弹出、再次展开使用缓存', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    reply(transport.of('page')[0], pagePayload());
    await settle(rt);
    for (const call of transport.of('facts')) {
      reply(call, factsPayload([fact('s1', 'c1', { startSeq: 4, endSeq: 9 })]));
    }
    await settle(rt);
    let text = treeText(rt.tree);
    expect(text).toContain('查看当时摘要');
    expect(text).not.toContain('当时摘要正文');
    expect(transport.of('summary')).toHaveLength(0);

    findButtons(rt.tree).find((button) => treeText(button) === '查看当时摘要').props.onClick();
    await settle(rt);
    expect(transport.of('summary')).toHaveLength(1);
    expect(transport.of('summary')[0].body).toEqual({
      contractVersion: 1, kind: 'summary', sessionId: 's1', compactionId: 'c1',
    });
    text = treeText(rt.tree);
    expect(text).toContain('正在读取原始会话日志中的当时摘要…');
    expect(transport.of('summary')[0].init.signal).toBeInstanceOf(AbortSignal);

    // 请求仍在途时用户收起：结果照常缓存，但不夺回展开状态。
    findButtons(rt.tree).find((button) => treeText(button) === '收起当时摘要').props.onClick();
    await settle(rt);
    expect(treeText(rt.tree)).not.toContain('正在读取原始会话日志中的当时摘要');
    reply(transport.of('summary')[0], {
      contractVersion: 1, status: 'ok', kind: 'summary',
      summary: { state: 'available', text: '这份当时摘要只从原始日志读取。', message: null, retryable: false },
    });
    await settle(rt);
    text = treeText(rt.tree);
    expect(text).not.toContain('这份当时摘要只从原始日志读取。');
    expect(text).toContain('查看当时摘要');
    expect(text).not.toContain('上次读取未成功');

    findButtons(rt.tree).find((button) => treeText(button) === '查看当时摘要').props.onClick();
    await settle(rt);
    text = treeText(rt.tree);
    expect(text).toContain('当时摘要正文 · 来自原始会话日志');
    expect(text).toContain('这份当时摘要只从原始日志读取。');
    expect(transport.of('summary')).toHaveLength(1);
    expect(findButtons(rt.tree).filter((button) => treeText(button) === '收起当时摘要')).toHaveLength(2);

    findButtons(rt.tree).find((button) => treeText(button) === '收起当时摘要').props.onClick();
    await settle(rt);
    expect(treeText(rt.tree)).not.toContain('这份当时摘要只从原始日志读取。');
    findButtons(rt.tree).find((button) => treeText(button) === '查看当时摘要').props.onClick();
    await settle(rt);
    expect(treeText(rt.tree)).toContain('这份当时摘要只从原始日志读取。');
    expect(transport.of('summary')).toHaveLength(1);
    rt.unmount();
  });

  it('摘要不可读时保留统计数字并说明原因；仅可重试失败提供重试', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    reply(transport.of('page')[0], pagePayload());
    await settle(rt);
    for (const call of transport.of('facts')) {
      reply(call, factsPayload([
        fact('s1', 'c1', { netTokens: 4321 }),
        fact('s1', 'c2', { startSeq: 4, endSeq: 9, netTokens: 8642 }),
      ]));
    }
    await settle(rt);
    let text = treeText(rt.tree);
    expect(text).toContain('2.6ktokens');
    expect(text).toContain('净节省 tokens4.3k');
    expect(text).toContain('净节省 tokens8.6k');

    findButtons(rt.tree).find((button) => treeText(button) === '查看当时摘要').props.onClick();
    await settle(rt);
    reply(transport.of('summary')[0], {
      contractVersion: 1, status: 'ok', kind: 'summary',
      summary: { state: 'missing', text: null, message: '原始会话日志已移除，无法查看当时摘要。', retryable: false },
    });
    await settle(rt);
    text = treeText(rt.tree);
    expect(text).toContain('原始会话日志已移除，无法查看当时摘要。');
    expect(text).not.toContain('重试读取');
    expect(text).toContain('2.6ktokens');
    expect(text).toContain('净节省 tokens4.3k');
    expect(text).toContain('净节省 tokens8.6k');

    // 第二笔的按钮此时排在最前（第一笔正展开）。临时失败必须能重试，重试成功只替换正文。
    const open = findButtons(rt.tree).filter((button) => treeText(button) === '查看当时摘要');
    open.at(-1).props.onClick();
    await settle(rt);
    expect(transport.of('summary')).toHaveLength(2);
    expect(transport.of('summary')[1].body.compactionId).toBe('c2');
    reply(transport.of('summary')[1], {
      contractVersion: 1, status: 'ok', kind: 'summary',
      summary: { state: 'unavailable', text: null, message: '原始会话日志暂时无法读取，请稍后重试。', retryable: true },
    });
    await settle(rt);
    text = treeText(rt.tree);
    expect(text).toContain('原始会话日志暂时无法读取，请稍后重试。');
    const retries = findButtons(rt.tree).filter((button) => treeText(button) === '重试读取');
    expect(retries).toHaveLength(2);
    expect(text).toContain('2.6ktokens');
    expect(text).toContain('净节省 tokens4.3k');

    retries.at(-1).props.onClick();
    await settle(rt);
    expect(transport.of('summary')).toHaveLength(3);
    expect(transport.of('summary')[2].body.compactionId).toBe('c2');
    reply(transport.of('summary')[2], {
      contractVersion: 1, status: 'ok', kind: 'summary',
      summary: { state: 'available', text: '重试成功后读到的第二笔摘要。', message: null, retryable: false },
    });
    await settle(rt);
    text = treeText(rt.tree);
    expect(text).toContain('重试成功后读到的第二笔摘要。');
    expect(text).not.toContain('原始会话日志暂时无法读取，请稍后重试。');
    expect(text).toContain('2.6ktokens');
    expect(text).toContain('净节省 tokens8.6k');
    rt.unmount();
  });
});

describe('压缩页签隐藏宿主对话输入区', () => {
  const composerEntries = (registrations: any[]) => registrations.filter((entry) => entry.name === 'conversation.composer');
  const activeComposer = (registrations: any[]) => composerEntries(registrations).filter((entry) => !entry.disposed);

  it('只在页签挂载时低优先级接管当前会话，卸载即释放默认输入区', () => {
    const { rt, mount, registrations } = setupUi();
    expect(composerEntries(registrations)).toHaveLength(0);

    mount({ sessionId: 'session-a' });
    const entries = composerEntries(registrations);
    expect(entries).toHaveLength(1);
    const takeover = entries[0];
    expect(takeover.priority).toBe(100);
    expect(takeover.disposed).toBe(false);
    expect(takeover.target({})).toBeNull();
    expect(takeover.select({ sessionId: 'session-a' })).toBe(true);
    expect(takeover.select({ sessionId: 'session-b' })).toBeNull();
    expect(takeover.select(null)).toBeNull();
    expect(takeover.select(undefined)).toBeNull();
    expect(takeover.select({})).toBeNull();

    rt.unmount();
    expect(takeover.disposed).toBe(true);
    expect(activeComposer(registrations)).toHaveLength(0);
  });

  it('同一会话重渲染不重复注册；切换会话先释放旧条目，新条目只匹配新会话', () => {
    const { rt, mount, registrations } = setupUi();
    mount({ sessionId: 'session-a' });
    rt.render();
    expect(activeComposer(registrations)).toHaveLength(1);
    const first = activeComposer(registrations)[0];

    rt.props = { ...rt.props, sessionId: 'session-b' };
    rt.render();
    expect(composerEntries(registrations)).toHaveLength(2);
    expect(first.disposed).toBe(true);
    const active = activeComposer(registrations);
    expect(active).toHaveLength(1);
    expect(active[0].select({ sessionId: 'session-a' })).toBeNull();
    expect(active[0].select({ sessionId: 'session-b' })).toBe(true);

    rt.unmount();
    expect(activeComposer(registrations)).toHaveLength(0);
  });

  it('缺少注入的宿主 slots 或非字符串会话 ID 时不注册，也不越过挂载边界', () => {
    const first = setupUi();
    first.mount({ sessionId: undefined });
    expect(composerEntries(first.registrations)).toHaveLength(0);
    first.rt.unmount();

    const second = setupUi();
    second.mount({ strataSlots: undefined });
    expect(composerEntries(second.registrations)).toHaveLength(0);
    second.rt.unmount();

    const third = setupUi();
    third.mount({ sessionId: 123 });
    expect(composerEntries(third.registrations)).toHaveLength(0);
    third.rt.unmount();
  });

  it('优先级低于审批、提问、CUA 与子代理接管，只有这些接管都不命中时才隐藏默认输入区', () => {
    const { rt, mount, registrations } = setupUi();
    mount({ sessionId: 'session-a' });
    const own = activeComposer(registrations);
    expect(own).toHaveLength(1);
    let approvalPending = false;
    const chain = [
      { name: 'ui-subagent', priority: -10, select: () => null },
      { name: 'cua', priority: -1, select: () => null },
      { name: 'ui-user-questions', priority: 0, select: () => null },
      { name: 'ui-approval', priority: 1, select: () => approvalPending ? { request: 'approval' } : null },
      ...own,
    ].sort((left, right) => left.priority - right.priority);
    const winner = (owner: any) => chain.find((entry) => entry.select(owner) != null);

    expect(own[0].priority).toBeGreaterThan(1);
    expect(winner({ sessionId: 'session-a' })?.name).toBe('conversation.composer');
    approvalPending = true;
    expect(winner({ sessionId: 'session-a' })?.name).toBe('ui-approval');
    approvalPending = false;
    expect(winner({ sessionId: 'session-b' })).toBeUndefined();
    rt.unmount();
  });
});

// ---------------------------------------------------------------- 真实路由夹具
// 这里不使用手写响应：页面经真实 client.js 传输打到插件真实注册的统计路由，
// 路由背后是真实 StatsReadService、SQLite 读池和真实失效流；后台写入直接走
// IndexRepository 提交事务。真实宿主/浏览器截图与性能门仍归 Task 10。

async function waitFor(predicate: () => boolean, rt?: any, timeoutMs = 8000): Promise<void> {
  const started = Date.now();
  for (;;) {
    if (rt && rt.dirty) rt.render();
    if (predicate()) return;
    if (Date.now() - started > timeoutMs) throw new Error('统计页签真实路由流程超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function commitRealSession(repo: IndexRepository, sessionId: string, facts: FactCandidate[]) {
  const identity = `identity-${sessionId}`;
  const now = 1_000;
  await repo.registerSource({ sessionId, logIdentity: identity, targetSeq: 100, now });
  const lease = await repo.claim({ sessionId, owner: 't9-page-flow', now, leaseMs: 10_000 });
  if (!lease) throw new Error('lease unavailable');
  await repo.commitBatch({
    lease: { sessionId: lease.sessionId, owner: lease.owner, epoch: lease.epoch },
    now: now + 1, baseline: lease.baseline, mode: 'append', logIdentity: identity,
    targetSeq: 100, coveredSeq: 100, readOffset: 101, indexerVersion: 1, facts, open: [],
    outcome: { status: 'ready' },
  });
}

const realFact = (
  compactionId: string, completedAt: number,
  grossTokens: number | null, summaryTokens: number | null, netTokens: number | null,
  meterVersion = 1, startSeq = 1,
): FactCandidate => ({
  compactionId, kind: 'compress', startSeq, endSeq: startSeq + 1, completedAt, recordedAt: completedAt,
  grossTokens, summaryTokens, netTokens, meterVersion,
});

describe('全局统计页签真实路由与真实 SQLite 流程', () => {
  it('空库首屏只报读取进度；后台提交不自动刷新，手动刷新后才画出概览、会话与选中明细', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'strata-t9-page-'));
    const store = await openStore({ dbPath: join(dir, 'strata.sqlite3'), readWorkers: 1 });
    const routes = new Map<string, StatsFetchRouteLike>();
    const hub = new StatsInvalidationHub();
    const service = new StatsReadService(store, {
      now: () => Date.parse('2026-12-20T10:00:00.000Z'),
      resolveSessionName: (id) => id === 's1' ? '会话一' : null,
    });
    let dispose: (() => Promise<void>) | undefined;
    let rt: any;
    try {
      dispose = await registerStatsRoutes({
        connection: {
          fetch: {
            register(route: StatsFetchRouteLike) {
              routes.set(route.path, route);
              return () => { routes.delete(route.path); };
            },
          },
        },
      } as any, { reader: service, hub, heartbeatMs: 5000, retryMs: 60000 });
      const seenPaths: string[] = [];
      const routeFetch = async (url: string, init: any) => {
        const pathname = new URL(url).pathname;
        seenPaths.push(pathname);
        const route = routes.get(pathname);
        if (!route) return new Response('not found', { status: 404 });
        return route.fetch(new Request(url, init));
      };
      const loaded = loadPlugin({ __DSH_TRANSPORT__: { fetch: routeFetch } });
      rt = loaded.rt;
      const mainRegistration = loaded.registrations.find((entry: any) => entry.name === 'main');
      rt.mount(mainRegistration.target, {});

      await waitFor(() => {
        const text = treeText(rt.tree);
        return text.includes('尚无已统计结果，正在读取会话') && text.includes('尚未发现可核对的会话');
      }, rt);
      let text = treeText(rt.tree);
      expect(text).toContain('尚无已统计结果，正在读取会话');
      expect(text).not.toContain('补齐中');
      expect(text).not.toContain('已提交压缩');
      expect(seenPaths).toContain('/api/context-strata/stats');
      expect(seenPaths).not.toContain('/api/context-strata/stats/events');
      expect(seenPaths.some((path) => path.includes('/view'))).toBe(false);

      const repo = new IndexRepository(store);
      await commitRealSession(repo, 's1', [
        realFact('strata:r1', 500, 100, 30, 70, 1, 1),
        realFact('strata:r2', 600, 50, 60, -10, 1, 3),
      ]);
      await commitRealSession(repo, 's2', [realFact('strata:r3', 600, 10, 10, 0, 1, 1)]);
      await commitRealSession(repo, 's3', [realFact('strata:r4', 700, null, null, null, 2, 1)]);
      // 写入完成后的失效通知不会再让页签自动重读。
      hub.invalidate();
      await flush();
      await settle(rt);
      text = treeText(rt.tree);
      expect(text).toContain('尚无已统计结果，正在读取会话');
      expect(text).not.toContain('已提交压缩');
      expect(seenPaths.filter((path) => path === '/api/context-strata/stats')).toHaveLength(1);

      // 首次建立索引期间仍保留手动刷新入口；只有用户点它才重新读取。
      const refresh = findButtons(rt.tree).find((button: any) => treeText(button) === '刷新统计');
      expect(refresh).toBeDefined();
      refresh.props.onClick();

      await waitFor(() => {
        const current = treeText(rt.tree);
        return current.includes('60tokens') && current.includes('会话一')
          && current.includes('已提交压缩4 次') && current.includes('混合口径，数值不可直接混比')
          && current.includes('逐笔压缩记录');
      }, rt);
      text = treeText(rt.tree);
      expect(text).toContain('更新至：2026-12-20 10:00:00 UTC');
      expect(text).toContain('压缩前估算合计160');
      expect(text).toContain('摘要估算合计100');
      expect(text).toContain('混合口径，数值不可直接混比');
      expect(text).not.toContain('计量版本：v1');
      expect(text).toContain('会话一');
      expect(text).toContain('净节省60');
      expect(text).toContain('净节省0');
      expect(text).toContain('净节省—');
      // 默认按最近完成排序：最近完成的是 s3（700ms，s1/s2 为 600ms），进入即自动选中 s3 ；
      // 其事实只有空值，明细如实显示 — 而不是 0 或 s1 的数字。
      const defaultSelected = findRoleButtons(rt.tree).find((row: any) => String(row.props?.['aria-label'] || '').includes('会话 s3'));
      expect(defaultSelected?.props?.['aria-pressed']).toBe('true');
      expect(text).toContain('压缩前 —');
      expect(text).toContain('净节省 tokens—');

      // 点选 s1：两笔事实自动读取；净节省为负的一笔如实显示净增比例。
      const s1row = findRoleButtons(rt.tree).filter((row: any) => row.props?.onClick)
        .find((row: any) => String(row.props?.['aria-label'] || '').includes('会话 s1'));
      expect(s1row).toBeDefined();
      s1row.props.onClick();
      await waitFor(() => {
        const current = treeText(rt.tree);
        const selected = findRoleButtons(rt.tree).find((row: any) => String(row.props?.['aria-label'] || '').includes('会话 s1'));
        return selected?.props?.['aria-pressed'] === 'true' && current.includes('净节省 tokens70');
      }, rt);
      text = treeText(rt.tree);
      expect(text).toContain('#1–2');
      expect(text).toContain('#3–4');
      expect(text).toContain('净节省 tokens70');
      expect(text).toContain('净节省 tokens-10');
      expect(text).toContain('省约 70%');
      expect(text).toContain('净增 20%');
      // 真实契约的时间是毫秒数：最近完成、会话行与趋势日都必须正确解码，不能落成「暂无/未知日期」。
      expect(text).toContain('最近完成1970-01-01');
      expect(text).toContain('1970-01-01');
      expect(text).not.toContain('未知日期');
      expect(text).not.toContain('时间格式异常');
      expect(text).not.toContain('补齐中');

      // 点选只有空值事实的会话：明细经真实会话筛选路由返回，NULL 不当 0。
      const rows = findRoleButtons(rt.tree).filter((row: any) => row.props?.onClick);
      const s3row = rows.find((row: any) => String(row.props?.['aria-label'] || '').includes('会话 s3'));
      expect(s3row).toBeDefined();
      s3row.props.onClick();
      await waitFor(() => {
        const current = treeText(rt.tree);
        const selected = findRoleButtons(rt.tree).find((row: any) => String(row.props?.['aria-label'] || '').includes('会话 s3'));
        return selected?.props?.['aria-pressed'] === 'true'
          && current.includes('压缩前 —') && current.includes('净节省 tokens—');
      }, rt);
      text = treeText(rt.tree);
      expect(text).toContain('摘要估算 —');
      expect(text).toContain('净节省占压缩前—');
    } finally {
      if (rt) rt.unmount();
      if (dispose) await dispose();
      await store.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20000);
});

// ---------------------------------------------------------------- 压缩总开关

function makeWriteTransport() {
  const transport: any = makeTransport();
  transport.writeCalls = [] as any[];
  transport.writeCompression = (enabled: boolean, opts: any) =>
    new Promise((resolve, reject) => { transport.writeCalls.push({ enabled, opts, resolve, reject }); });
  return transport;
}

function statsErrorLike(code: string, message: string, retryable: boolean) {
  const err: any = new Error(message);
  err.name = 'StatsReadError';
  err.code = code;
  err.retryable = retryable;
  return err;
}

describe('压缩总开关传输', () => {
  it('POST 设置路由携带契约版本与布尔值；成功回落实读值；错误保留大写 code 与 retryable', async () => {
    const posts: any[] = [];
    const replies: any[] = [
      { status: 200, body: { contractVersion: 1, status: 'ok', compressionEnabled: false, changed: true } },
      { status: 409, body: { contractVersion: 1, status: 'error', error: { code: 'CONFIG_EDIT_REJECTED', message: '配置写入被拒绝', retryable: false } } },
      { status: 200, body: { contractVersion: 1, status: 'ok', compressionEnabled: false, growthTokens: 50000, changed: true } },
    ];
    const transport = loadPlugin({
      __DSH_TRANSPORT__: {
        fetch(url: string, init: any) {
          posts.push({ url, init });
          const reply = replies.shift();
          return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status }));
        },
      },
    }).plugin.__strataTest.createStatsTransport(undefined);
    await expect(transport.writeCompression(false, {})).resolves.toEqual({ compressionEnabled: false, changed: true });
    expect(posts[0].url).toBe('http://127.0.0.1:3080/api/context-strata/settings');
    expect(JSON.parse(posts[0].init.body)).toEqual({ contractVersion: 1, compressionEnabled: false });
    await expect(transport.writeCompression(true, {})).rejects.toMatchObject({
      name: 'StatsReadError', code: 'CONFIG_EDIT_REJECTED', retryable: false,
    });
    expect(JSON.parse(posts[1].init.body)).toEqual({ contractVersion: 1, compressionEnabled: true });
    await expect(transport.writeCompression(false, {})).resolves.toEqual({ compressionEnabled: false, changed: true });
  });
});

describe('提醒阈值设置传输（writeSettings）', () => {
  function transportWithReplies(replies: any[], posts: any[]) {
    return loadPlugin({
      __DSH_TRANSPORT__: {
        fetch(url: string, init: any) {
          posts.push({ url, init });
          const reply = replies.shift();
          return Promise.resolve(new Response(JSON.stringify(reply.body), { status: reply.status }));
        },
      },
    }).plugin.__strataTest.createStatsTransport(undefined);
  }

  it('只给 growthTokens 时请求体只带该键，响应双键被收下', async () => {
    const posts: any[] = [];
    const transport = transportWithReplies([
      { status: 200, body: { contractVersion: 1, status: 'ok', compressionEnabled: true, growthTokens: 100000, changed: true } },
    ], posts);
    await expect(transport.writeSettings({ growthTokens: 100000 }, {})).resolves.toEqual({
      compressionEnabled: true, growthTokens: 100000, changed: true,
    });
    expect(JSON.parse(posts[0].init.body)).toEqual({ contractVersion: 1, growthTokens: 100000 });
  });

  it('阈值路径响应缺 growthTokens 或值域非法 → bad-response', async () => {
    const posts: any[] = [];
    const transport = transportWithReplies([
      { status: 200, body: { contractVersion: 1, status: 'ok', compressionEnabled: true, changed: true } },
      { status: 200, body: { contractVersion: 1, status: 'ok', compressionEnabled: true, growthTokens: -5, changed: true } },
    ], posts);
    await expect(transport.writeSettings({ growthTokens: 100000 }, {})).rejects.toMatchObject({
      name: 'StatsReadError', code: 'bad-response',
    });
    await expect(transport.writeSettings({ growthTokens: 100000 }, {})).rejects.toMatchObject({
      name: 'StatsReadError', code: 'bad-response',
    });
  });

});

describe('压缩总开关控制器', () => {
  it('page 读取同步落定开关值；值为未知时切换不发请求', async () => {
    const transport = makeWriteTransport();
    const { controller, latest } = startController({ transport });
    controller.start();
    expect(latest().compressionEnabled).toBeUndefined();
    controller.toggleCompression();
    await flush();
    expect(transport.writeCalls).toHaveLength(0);
    transport.of('page')[0].resolve(pagePayload({ compressionEnabled: true }));
    await flush();
    expect(latest().compressionEnabled).toBe(true);
    controller.stop();
  });

  it('切换进入 pending 且不乐观翻转，重复点击被忽略，成功落实读值并清 pending/error', async () => {
    const transport = makeWriteTransport();
    const { controller, latest } = startController({ transport });
    controller.start();
    transport.of('page')[0].resolve(pagePayload({ compressionEnabled: true }));
    await flush();
    controller.toggleCompression();
    expect(transport.writeCalls).toHaveLength(1);
    expect(transport.writeCalls[0].enabled).toBe(false);
    expect(latest().compressionPending).toBe(true);
    expect(latest().compressionEnabled).toBe(true);
    controller.toggleCompression();
    expect(transport.writeCalls).toHaveLength(1);
    transport.writeCalls[0].resolve({ compressionEnabled: false, changed: true });
    await flush();
    expect(latest().compressionEnabled).toBe(false);
    expect(latest().compressionPending).toBe(false);
    expect(latest().compressionError).toBeNull();
    controller.stop();
  });

  it('切换失败保持原值、写入 error 并静默重取一次对账', async () => {
    const transport = makeWriteTransport();
    const { controller, latest } = startController({ transport });
    controller.start();
    transport.of('page')[0].resolve(pagePayload({ compressionEnabled: true }));
    await flush();
    controller.toggleCompression();
    transport.writeCalls[0].reject(statsErrorLike('CONFIG_EDIT_REJECTED', '配置写入被拒绝', false));
    await flush();
    expect(latest().compressionEnabled).toBe(true);
    expect(latest().compressionPending).toBe(false);
    expect(latest().compressionError).toMatchObject({ code: 'CONFIG_EDIT_REJECTED', message: '配置写入被拒绝' });
    expect(transport.of('page')).toHaveLength(2);
    transport.of('page')[1].resolve(pagePayload({ compressionEnabled: false }));
    await flush();
    expect(latest().compressionEnabled).toBe(false);
    controller.stop();
  });

  it('会话列表响应同样落定开关值（每次 stats 响应刷新）', async () => {
    const transport = makeWriteTransport();
    const { controller, latest } = startController({ transport });
    controller.start();
    transport.of('page')[0].resolve(pagePayload({ compressionEnabled: true }));
    await flush();
    expect(latest().compressionEnabled).toBe(true);
    controller.retrySessions();
    transport.of('sessions')[0].resolve(sessionsPayload([], { compressionEnabled: false }));
    await flush();
    expect(latest().compressionEnabled).toBe(false);
    controller.stop();
  });

  it('切换请求被中止时清 pending、保持原值且不写 error', async () => {
    const transport = makeWriteTransport();
    const { controller, latest } = startController({ transport });
    controller.start();
    transport.of('page')[0].resolve(pagePayload({ compressionEnabled: true }));
    await flush();
    controller.toggleCompression();
    expect(latest().compressionPending).toBe(true);
    const abortErr: any = new Error('aborted');
    abortErr.name = 'AbortError';
    transport.writeCalls[0].reject(abortErr);
    await flush();
    expect(latest().compressionPending).toBe(false);
    expect(latest().compressionEnabled).toBe(true);
    expect(latest().compressionError).toBeNull();
    controller.stop();
  });
});

describe('提醒阈值控制器状态', () => {
  function makeSettingsTransport() {
    const transport: any = makeTransport();
    transport.writeCalls = [] as any[];
    transport.growthCalls = [] as any[];
    transport.writeCompression = (enabled: boolean, opts: any) =>
      new Promise((resolve, reject) => { transport.writeCalls.push({ enabled, opts, resolve, reject }); });
    transport.writeSettings = (patch: any, opts: any) =>
      new Promise((resolve, reject) => { transport.growthCalls.push({ patch, opts, resolve, reject }); });
    return transport;
  }

  it('page 落定同步阈值；saveGrowthTokens 成功取回显、失败记 growthError 并恢复可编辑', async () => {
    const transport = makeSettingsTransport();
    const { controller, latest } = startController({ transport });
    controller.start();
    transport.of('page')[0].resolve(pagePayload({ compressionEnabled: true, growthTokens: 50000 }));
    await flush();
    expect(latest().growthTokens).toBe(50000);
    controller.saveGrowthTokens(100000);
    expect(transport.growthCalls).toHaveLength(1);
    expect(transport.growthCalls[0].patch).toEqual({ growthTokens: 100000 });
    expect(latest().growthPending).toBe(true);
    expect(latest().growthError).toBeNull();
    transport.growthCalls[0].resolve({ compressionEnabled: true, growthTokens: 100000, changed: true });
    await flush();
    expect(latest().growthTokens).toBe(100000);
    expect(latest().growthPending).toBe(false);
    expect(latest().growthError).toBeNull();
    controller.saveGrowthTokens(60000);
    transport.growthCalls[1].reject(statsErrorLike('INVALID_REQUEST', '提醒阈值需在 5k–1000k 之间', false));
    await flush();
    expect(latest().growthPending).toBe(false);
    expect(latest().growthError).toMatchObject({ code: 'INVALID_REQUEST', message: '提醒阈值需在 5k–1000k 之间' });
    expect(latest().growthTokens).toBe(100000);
    controller.stop();
  });

  it('pending 期间 page 落定丢弃对应字段更新，随后以保存/切换结果为准（growthTokens/compressionEnabled 参数化）', async () => {
    for (const row of [
      {
        field: 'growthTokens', pendingKey: 'growthPending',
        initial: { compressionEnabled: true, growthTokens: 50000 },
        inFlight: { compressionEnabled: true, growthTokens: 70000 },
        preserved: 50000, expected: 100000,
        result: { compressionEnabled: true, growthTokens: 100000, changed: true },
      },
      {
        field: 'compressionEnabled', pendingKey: 'compressionPending',
        initial: { compressionEnabled: true },
        inFlight: { compressionEnabled: false },
        preserved: true, expected: false,
        result: { compressionEnabled: false, changed: true },
      },
    ]) {
      const transport = makeSettingsTransport();
      const { controller, latest } = startController({ transport });
      controller.start();
      transport.of('page')[0].resolve(pagePayload(row.initial));
      await flush();
      if (row.field === 'growthTokens') controller.saveGrowthTokens(100000);
      else controller.toggleCompression();
      expect(latest()[row.pendingKey]).toBe(true);
      controller.retry();
      expect(transport.of('page')).toHaveLength(2);
      transport.of('page')[1].resolve(pagePayload(row.inFlight));
      await flush();
      expect(latest()[row.field]).toBe(row.preserved);
      expect(latest()[row.pendingKey]).toBe(true);
      if (row.field === 'growthTokens') transport.growthCalls[0].resolve(row.result);
      else transport.writeCalls[0].resolve(row.result);
      await flush();
      expect(latest()[row.field]).toBe(row.expected);
      expect(latest()[row.pendingKey]).toBe(false);
      controller.stop();
    }
  });

  it('在途旧 page 读在保存成功后落地不盖回双键（epoch 整单丢弃）', async () => {
    const transport = makeSettingsTransport();
    const { controller, latest } = startController({ transport });
    controller.start();
    transport.of('page')[0].resolve(pagePayload({ compressionEnabled: true, growthTokens: 50000 }));
    await flush();
    controller.retry();
    expect(transport.of('page')).toHaveLength(2);
    controller.saveGrowthTokens(100000);
    transport.growthCalls[0].resolve({ compressionEnabled: true, growthTokens: 100000, changed: true });
    await flush();
    expect(latest().growthTokens).toBe(100000);
    transport.of('page')[1].resolve(pagePayload({ compressionEnabled: false, growthTokens: 50000 }));
    await flush();
    expect(latest().growthTokens).toBe(100000);
    expect(latest().compressionEnabled).toBe(true);
    controller.stop();
  });
});

describe('会话模式控制器', () => {
  it('start 只发 sessions 单行与 facts，不发 page；setSort/selectSession 不发请求', async () => {
    const { transport, controller, latest } = startController({ options: { fixedSessionId: 's9' } });
    controller.start();
    expect(transport.of('page')).toHaveLength(0);
    expect(transport.of('sessions')).toHaveLength(1);
    expect(transport.of('sessions')[0].req).toMatchObject({ kind: 'sessions', sessionId: 's9', limit: 1, sort: 'net' });
    expect(transport.of('facts')).toHaveLength(1);
    expect(transport.of('facts')[0].req).toMatchObject({ kind: 'facts', sessionId: 's9' });
    transport.of('sessions')[0].resolve(sessionsPayload([session('s9', '本会话')]));
    await flush();
    expect(latest().selectedSessionId).toBe('s9');
    expect(latest().hero).toMatchObject({ sessionId: 's9' });
    expect(latest().heroError).toBeNull();
    controller.setSort('count');
    controller.selectSession('s1');
    await flush();
    expect(transport.calls).toHaveLength(2);
    controller.stop();
  });

  it('hero 空行落 null 且无错误；读取失败记 heroError 不崩', async () => {
    const first = startController({ options: { fixedSessionId: 's9' } });
    first.controller.start();
    first.transport.of('sessions')[0].resolve(sessionsPayload([]));
    await flush();
    expect(first.latest().hero).toBeNull();
    expect(first.latest().heroError).toBeNull();
    first.controller.stop();

    const second = startController({ options: { fixedSessionId: 's9' } });
    second.controller.start();
    second.transport.of('sessions')[0].reject(statsErrorLike('unavailable', '统计库不可用', true));
    await flush();
    expect(second.latest().hero).toBeNull();
    expect(second.latest().heroError).toContain('统计库不可用');
    second.controller.stop();
  });

  it('会话模式 retry 只重跑 hero 与 facts', async () => {
    const { transport, controller } = startController({ options: { fixedSessionId: 's9' } });
    controller.start();
    transport.of('sessions')[0].resolve(sessionsPayload([session('s9', '本会话')]));
    transport.of('facts')[0].resolve(factsPayload([fact('s9', 'c1')]));
    await flush();
    controller.retry();
    expect(transport.of('page')).toHaveLength(0);
    expect(transport.of('sessions')).toHaveLength(2);
    expect(transport.of('facts')).toHaveLength(2);
    controller.stop();
  });
});

describe('摘要两态缓存', () => {
  function summaryPayload(summary: any) {
    return {
      contractVersion: 1, status: 'ok', kind: 'summary', availability: 'ready', dataVersion: 'dv1',
      observedAt: '2026-12-17T08:00:01.000Z', unavailable: null, summary,
    };
  }

  it('missing/unavailable 展开收起再展开不重发请求；retrySummary 强制重拉', async () => {
    for (const row of [
      { state: 'missing', message: '当时摘要未保存', retryable: false },
      { state: 'unavailable', message: '摘要存储暂时不可用', retryable: true },
    ]) {
      const transport = makeTransport();
      const { controller, latest } = startController({ transport });
      controller.start();
      transport.of('page')[0].resolve(pagePayload());
      await flush();
      const key = 's1\u0000c1';
      controller.toggleSummary('s1', 'c1');
      expect(transport.of('summary')).toHaveLength(1);
      transport.of('summary')[0].resolve(summaryPayload({ state: row.state, text: null, message: row.message, retryable: row.retryable }));
      await flush();
      expect(latest().summaries[key].open).toBe(true);
      expect(latest().summaries[key].message).toBe(row.message);
      controller.toggleSummary('s1', 'c1');
      expect(latest().summaries[key].open).toBe(false);
      controller.toggleSummary('s1', 'c1');
      await flush();
      expect(latest().summaries[key].open).toBe(true);
      expect(transport.of('summary')).toHaveLength(1);
      controller.retrySummary('s1', 'c1');
      expect(transport.of('summary')).toHaveLength(2);
      controller.stop();
    }
  });
});

describe('压缩总开关页签 UI', () => {
  function findSwitch(tree: any) {
    return findButtons(tree).find((button: any) => button.props?.role === 'switch');
  }

  it('就绪态渲染滑块开关，点击 POST 设置路由并按实读值翻转', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    reply(transport.of('page')[0], pagePayload({ compressionEnabled: true }));
    await settle(rt);
    const sw = findSwitch(rt.tree);
    expect(sw).toBeDefined();
    expect(sw.props['aria-checked']).toBe('true');
    expect(sw.props.disabled).toBeFalsy();
    expect(sw.props.className).toContain('is-on');
    expect(treeText(rt.tree)).toContain('插件压缩');
    expect(treeText(rt.tree)).toContain('开启');
    sw.props.onClick();
    await settle(rt);
    const settingsCall = transport.calls.find((call: any) => call.url.endsWith('/api/context-strata/settings'));
    expect(settingsCall).toBeDefined();
    expect(settingsCall.body).toEqual({ contractVersion: 1, compressionEnabled: false });
    reply(settingsCall, { contractVersion: 1, status: 'ok', compressionEnabled: false, changed: true });
    await settle(rt);
    const flipped = findSwitch(rt.tree);
    expect(flipped.props['aria-checked']).toBe('false');
    expect(flipped.props.className).not.toContain('is-on');
    expect(treeText(rt.tree)).toContain('关闭');
    rt.unmount();
  });

  it('非就绪 stage 渲染禁用开关；值未知时无 aria-checked、状态字显「未知」', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    let sw = findSwitch(rt.tree);
    expect(sw).toBeDefined();
    expect(sw.props.disabled).toBe(true);
    expect(sw.props['aria-checked']).toBeUndefined();
    expect(treeText(rt.tree)).toContain('未知');
    reply(transport.of('page')[0], {
      contractVersion: 1, status: 'ok', kind: 'page', availability: 'unavailable',
      dataVersion: null, observedAt: '2026-12-17T08:00:01.000Z',
      unavailable: { code: 'unavailable', message: '统计库暂时不可用', retryable: true },
      compressionEnabled: true,
    });
    await settle(rt);
    sw = findSwitch(rt.tree);
    expect(sw).toBeDefined();
    expect(sw.props.disabled).toBe(true);
    rt.unmount();
  });

  it('切换失败展示错误行、保持原值，并静默重取对账', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    reply(transport.of('page')[0], pagePayload({ compressionEnabled: true }));
    await settle(rt);
    findSwitch(rt.tree).props.onClick();
    await settle(rt);
    const settingsCall = transport.calls.find((call: any) => call.url.endsWith('/api/context-strata/settings'));
    expect(settingsCall).toBeDefined();
    reply(settingsCall, {
      contractVersion: 1, status: 'error',
      error: { code: 'CONFIG_EDIT_REJECTED', message: '配置写入被拒绝：测试原因', retryable: false },
    }, 409);
    await settle(rt);
    const sw = findSwitch(rt.tree);
    expect(sw.props['aria-checked']).toBe('true');
    expect(sw.props.disabled).toBeFalsy();
    const text = treeText(rt.tree);
    expect(text).toContain('切换失败');
    expect(text).toContain('配置写入被拒绝：测试原因');
    expect(transport.of('page')).toHaveLength(2);
    reply(transport.of('page')[1], pagePayload({ compressionEnabled: true }));
    await settle(rt);
    rt.unmount();
  });
});

// ---------------------------------------------------------------- 双页拆分与阈值设置（T10）

function findFunctionButton(tree: any, predicate: (button: any) => boolean) {
  return findButtons(tree).find(predicate);
}

function jumpButton(tree: any) {
  return findButtons(tree).find((button: any) => treeText(button).includes('查看全部统计'));
}

describe('会话页签只读视图', () => {
  it('单会话就绪：无开关、无设置入口、无 page 请求，逐笔列表复用', async () => {
    const { transport, rt, mount } = setupUi();
    mount();
    await settle(rt);
    // 会话模式只发 sessions 单行 + facts，不发 page。
    expect(transport.of('page')).toHaveLength(0);
    expect(transport.of('sessions')[0].body).toMatchObject({ kind: 'sessions', sessionId: 's1', limit: 1, sort: 'net' });
    reply(transport.of('sessions')[0], sessionsPayload([session('s1', '会话一')]));
    await settle(rt);
    reply(transport.of('facts')[0], factsPayload([fact('s1', 'c1')]));
    await settle(rt);
    const text = treeText(rt.tree);
    expect(text).toContain('当前会话');
    expect(text).toContain('净节省');
    expect(text).toContain('查看当时摘要');
    expect(findButtons(rt.tree).some((b: any) => b.props?.role === 'switch')).toBe(false);
    expect(findButtons(rt.tree).some((b: any) => String(b.props?.['aria-label'] || '').includes('设置'))).toBe(false);
    rt.unmount();
  });

  it('零记录：ready+空行时 hero 显 0 与「本会话还没有压缩记录」', async () => {
    const { transport, rt, mount } = setupUi();
    mount();
    await settle(rt);
    reply(transport.of('sessions')[0], sessionsPayload([]));
    await settle(rt);
    reply(transport.of('facts')[0], factsPayload([]));
    await settle(rt);
    const text = treeText(rt.tree);
    expect(text).toContain('本会话还没有压缩记录');
    expect(text).toContain('0');
    rt.unmount();
  });

  it('概况未落定前显读取中，不把初始空态误报为零记录', async () => {
    const { transport, rt, mount } = setupUi();
    mount();
    await settle(rt);
    expect(transport.of('sessions')).toHaveLength(1);
    const text = treeText(rt.tree);
    expect(text).toContain('正在读取本会话概况');
    expect(text).not.toContain('本会话还没有压缩记录');
    rt.unmount();
  });

  it('概况读取失败时错误文案原样呈现（不显 undefined）', async () => {
    const { transport, rt, mount } = setupUi();
    mount();
    await settle(rt);
    reply(transport.of('sessions')[0], {
      contractVersion: 1, status: 'ok', kind: 'sessions', availability: 'unavailable',
      unavailable: { code: 'STATS_UNAVAILABLE', message: '本会话统计库重建中XYZ', retryable: true },
    });
    await settle(rt);
    const text = treeText(rt.tree);
    expect(text).toContain('本会话统计库重建中XYZ');
    expect(text).not.toContain('undefined');
    rt.unmount();
  });

  it('会话 ID 未注入时不建全局控制器、不发请求；ID 到达后恢复会话读取', async () => {
    const { transport, rt, mount } = setupUi();
    mount({ sessionId: undefined });
    await settle(rt);
    expect(transport.calls).toHaveLength(0);
    expect(treeText(rt.tree)).toContain('正在定位当前会话');
    rt.props = { ...rt.props, sessionId: 's1' };
    rt.render();
    await settle(rt);
    expect(transport.of('sessions')).toHaveLength(1);
    rt.unmount();
  });
});

describe('逐笔记录前端切片分页', () => {
  function manyFacts(sessionId: string, count: number) {
    return Array.from({ length: count }, (_, i) => fact(sessionId, 'c' + (i + 1)));
  }

  function pagerButton(rt: any, label: string) {
    return findButtons(rt.tree).find((b: any) => treeText(b) === label);
  }

  // 全局视图里 renderDetail 同时进的行内展开副本与右栏，浏览器靠 CSS 只显一份；
  // 计数只数右栏（.strata-detail）子树，页码条文本断言仍用整树。
  function detailFacts(rt: any) {
    const detail = findByClass(rt.tree, 'strata-detail')[0];
    return detail ? findByClass(detail, 'strata-fact') : [];
  }

  // 明细行序为最近在最上面；逐笔编号即期望的倒序序列本身。
  function factLabels(nodes: any[]) {
    return nodes.map((node: any) => {
      const match = treeText(node).match(/压缩 #(\d+)/);
      return match ? Number(match[1]) : null;
    });
  }

  it('全局详情：每页 10 条、全局序号不重置、翻到末页才显加载更多', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    reply(transport.of('page')[0], pagePayload({
      sessions: [session('s1', '会话一', { compressCount: 25 }), session('s2', '会话二', { lastCompletedAt: '2026-12-17T06:00:00.000Z' })],
    }));
    await settle(rt);
    for (const call of transport.of('facts')) {
      reply(call, factsPayload(manyFacts('s1', 25).reverse(), { nextCursor: 'facts-more' }));
    }
    await settle(rt);
    let text = treeText(rt.tree);
    expect(detailFacts(rt)).toHaveLength(10);
    expect(text).toContain('第 1 / 3 页 · 共 25 条');
    expect(factLabels(detailFacts(rt))).toEqual([25, 24, 23, 22, 21, 20, 19, 18, 17, 16]);
    expect(text).not.toContain('加载更多明细');
    expect(pagerButton(rt, '上一页').props.disabled).toBe(true);
    expect(pagerButton(rt, '下一页').props.disabled).toBe(false);

    pagerButton(rt, '下一页').props.onClick();
    await settle(rt);
    text = treeText(rt.tree);
    expect(detailFacts(rt)).toHaveLength(10);
    expect(text).toContain('第 2 / 3 页 · 共 25 条');
    expect(factLabels(detailFacts(rt))).toEqual([15, 14, 13, 12, 11, 10, 9, 8, 7, 6]);
    expect(text).not.toContain('加载更多明细');

    pagerButton(rt, '下一页').props.onClick();
    await settle(rt);
    text = treeText(rt.tree);
    expect(detailFacts(rt)).toHaveLength(5);
    expect(text).toContain('第 3 / 3 页 · 共 25 条');
    expect(factLabels(detailFacts(rt))).toEqual([5, 4, 3, 2, 1]);
    expect(pagerButton(rt, '下一页').props.disabled).toBe(true);
    expect(text).toContain('加载更多明细');

    pagerButton(rt, '上一页').props.onClick();
    await settle(rt);
    expect(treeText(rt.tree)).toContain('第 2 / 3 页 · 共 25 条');
    rt.unmount();
  });

  it('切换会话后页码回到第 1 页', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    reply(transport.of('page')[0], pagePayload({
      sessions: [session('s1', '会话一', { compressCount: 25 }), session('s2', '会话二', { compressCount: 25, lastCompletedAt: '2026-12-17T06:00:00.000Z' })],
    }));
    await settle(rt);
    for (const call of transport.of('facts')) reply(call, factsPayload(manyFacts('s1', 25).reverse()));
    await settle(rt);
    pagerButton(rt, '下一页').props.onClick();
    await settle(rt);
    pagerButton(rt, '下一页').props.onClick();
    await settle(rt);
    expect(treeText(rt.tree)).toContain('第 3 / 3 页 · 共 25 条');

    const s2row = findRoleButtons(rt.tree).find((row: any) => String(row.props?.['aria-label'] || '').includes('会话 s2'));
    expect(s2row).toBeDefined();
    s2row.props.onClick();
    await settle(rt);
    const lastFactsCall = transport.of('facts').at(-1);
    expect(lastFactsCall).toBeDefined();
    reply(lastFactsCall, factsPayload(manyFacts('s2', 25).reverse()));
    await settle(rt);
    const text = treeText(rt.tree);
    expect(text).toContain('第 1 / 3 页 · 共 25 条');
    expect(factLabels(detailFacts(rt))).toEqual([25, 24, 23, 22, 21, 20, 19, 18, 17, 16]);
    rt.unmount();
  });

  it('会话页签同样切片：15 条分 2 页且序号全局', async () => {
    const { transport, rt, mount } = setupUi();
    mount();
    await settle(rt);
    reply(transport.of('sessions')[0], sessionsPayload([session('s1', '会话一', { compressCount: 15 })]));
    await settle(rt);
    reply(transport.of('facts')[0], factsPayload(manyFacts('s1', 15).reverse()));
    await settle(rt);
    let text = treeText(rt.tree);
    expect(findByClass(rt.tree, 'strata-fact')).toHaveLength(10);
    expect(text).toContain('第 1 / 2 页 · 共 15 条');
    expect(factLabels(findByClass(rt.tree, 'strata-fact'))).toEqual([15, 14, 13, 12, 11, 10, 9, 8, 7, 6]);

    pagerButton(rt, '下一页').props.onClick();
    await settle(rt);
    text = treeText(rt.tree);
    expect(findByClass(rt.tree, 'strata-fact')).toHaveLength(5);
    expect(text).toContain('第 2 / 2 页 · 共 15 条');
    expect(factLabels(findByClass(rt.tree, 'strata-fact'))).toEqual([5, 4, 3, 2, 1]);
    rt.unmount();
  });

  it('记录不超过一页时不渲染页码条', async () => {
    const { transport, rt, mountGlobal } = setupUi();
    mountGlobal();
    await settle(rt);
    reply(transport.of('page')[0], pagePayload());
    await settle(rt);
    for (const call of transport.of('facts')) reply(call, factsPayload(manyFacts('s1', 3)));
    await settle(rt);
    expect(detailFacts(rt)).toHaveLength(3);
    expect(findButtons(rt.tree).some((b: any) => treeText(b) === '上一页' || treeText(b) === '下一页')).toBe(false);
    expect(treeText(rt.tree)).not.toContain('页 · 共');
    rt.unmount();
  });

});

describe('跳转探针（查看全部统计）', () => {
  it('main 条目未就绪时不渲染；订阅刷新后出现；点击调 selectPanel', async () => {
    const mainEntries: any[] = [];
    const s = setupUi({ slots: { mainEntries } });
    s.mount();
    await settle(s.rt);
    reply(s.transport.of('sessions')[0], sessionsPayload([session('s1', '会话一')]));
    await settle(s.rt);
    expect(jumpButton(s.rt.tree)).toBeUndefined();
    mainEntries.push({ options: { key: 'dsh-context-strata' } });
    s.notifySlots('main');
    await settle(s.rt);
    const button = jumpButton(s.rt.tree);
    expect(button).toBeDefined();
    button.props.onClick();
    await settle(s.rt);
    expect(s.orderLog).toContain('selectPanel:dsh-context-strata');
    s.rt.unmount();
  });

  it('layout 未捕获时即使探针就绪也不渲染按钮', async () => {
    const s = setupUi({ slots: { layout: 'off', mainEntries: [{ options: { key: 'dsh-context-strata' } }] } });
    s.mount();
    await settle(s.rt);
    reply(s.transport.of('sessions')[0], sessionsPayload([session('s1', '会话一')]));
    await settle(s.rt);
    expect(jumpButton(s.rt.tree)).toBeUndefined();
    s.rt.unmount();
  });

  it('selectPanel 抛错时按钮自隐', async () => {
    const s = setupUi({ slots: { layout: { throws: true }, mainEntries: [{ options: { key: 'dsh-context-strata' } }] } });
    s.mount();
    await settle(s.rt);
    reply(s.transport.of('sessions')[0], sessionsPayload([session('s1', '会话一')]));
    await settle(s.rt);
    const button = jumpButton(s.rt.tree);
    expect(button).toBeDefined();
    button.props.onClick();
    await settle(s.rt);
    expect(jumpButton(s.rt.tree)).toBeUndefined();
    s.rt.unmount();
  });
});

describe('数据库维护传输（runMaintenance）', () => {
  const okResult = {
    contractVersion: 1, status: 'ok',
    vacuum: 'done', checkpoint: 'merged', optimize: 'done',
    beforeBytes: 19292160, afterBytes: 11743232, freedBytes: 7548928, freedPages: 1130, durationMs: 1200,
  };

  function maintenanceTransport(queue: any[]) {
    const posts: any[] = [];
    const transport = loadPlugin({
      __DSH_TRANSPORT__: {
        fetch(url: string, init: any) {
          posts.push({ url, init });
          const next = queue.shift();
          if (next === 'network-fail') return Promise.reject(new Error('offline'));
          return Promise.resolve(new Response(JSON.stringify(next.body), { status: next.status ?? 200 }));
        },
      },
    }).plugin.__strataTest.createStatsTransport(undefined);
    return { transport, posts };
  }

  it('POST 维护路由仅带 contractVersion，成功提取结果字段', async () => {
    const { transport, posts } = maintenanceTransport([{ body: okResult }]);
    await expect(transport.runMaintenance({})).resolves.toEqual({
      vacuum: 'done', checkpoint: 'merged', optimize: 'done',
      beforeBytes: 19292160, afterBytes: 11743232, freedBytes: 7548928, freedPages: 1130, durationMs: 1200,
    });
    expect(posts).toHaveLength(1);
    expect(posts[0].url).toBe('http://127.0.0.1:3080/api/context-strata/maintenance');
    expect(JSON.parse(posts[0].init.body)).toEqual({ contractVersion: 1 });
  });

  it('404 映射不支持、409 保留错误码、坏形状 bad-response、网络失败 network', async () => {
    const { transport } = maintenanceTransport([
      { body: {}, status: 404 },
      { body: { contractVersion: 1, status: 'error', error: { code: 'STORE_BUSY', message: '数据库正忙', retryable: true } }, status: 409 },
      { body: { ...okResult, vacuum: 'weird' } },
      { body: { ...okResult, durationMs: -1 } },
      { body: { ...okResult, freedBytes: 'x' } },
      { body: { ...okResult, optimize: 'maybe' } },
      'network-fail',
    ]);
    await expect(transport.runMaintenance({})).rejects.toMatchObject({ name: 'StatsReadError', code: 'maintenance-unsupported' });
    await expect(transport.runMaintenance({})).rejects.toMatchObject({ name: 'StatsReadError', code: 'STORE_BUSY', message: '数据库正忙', retryable: true });
    for (let i = 0; i < 4; i += 1) {
      await expect(transport.runMaintenance({})).rejects.toMatchObject({ name: 'StatsReadError', code: 'bad-response' });
    }
    await expect(transport.runMaintenance({})).rejects.toMatchObject({ name: 'StatsReadError', code: 'network' });
  });
});

describe('数据库维护控制器状态', () => {
  const snapshot = {
    dbBytes: 19292160, freelistPages: 1130, pageCount: 4710,
    lastMaintenance: { at: new Date(2026, 11, 23, 15, 2, 0).getTime(), freedBytes: 7549747, durationMs: 1200 },
  };
  const result = {
    vacuum: 'done', checkpoint: 'merged', optimize: 'done',
    beforeBytes: 19292160, afterBytes: 11743232, freedBytes: 7548928, freedPages: 1130, durationMs: 1200,
  };

  function makeMaintenanceTransport() {
    const transport: any = makeTransport();
    transport.maintenanceCalls = [] as any[];
    transport.runMaintenance = (opts: any) =>
      new Promise((resolve, reject) => { transport.maintenanceCalls.push({ opts, resolve, reject }); });
    return transport;
  }

  it('page 落定同步维护快照；成功合成新快照，随后落地的在途旧 page 不盖回（epoch 守卫）', async () => {
    const transport = makeMaintenanceTransport();
    const { controller, latest } = startController({ transport });
    controller.start();
    transport.of('page')[0].resolve(pagePayload({ maintenance: snapshot }));
    await flush();
    expect(latest().maintenance).toEqual(snapshot);
    expect(latest().maintenancePending).toBe(false);
    controller.retry(); // 在途旧读：派发时捕获的 epoch 落后于维护成功后的 epoch
    expect(transport.of('page')).toHaveLength(2);
    controller.runMaintenance();
    expect(transport.maintenanceCalls).toHaveLength(1);
    expect(latest().maintenancePending).toBe(true);
    transport.maintenanceCalls[0].resolve(result);
    await flush();
    expect(latest().maintenancePending).toBe(false);
    expect(latest().maintenanceResult).toEqual(result);
    expect(latest().maintenanceError).toBeNull();
    expect(latest().maintenance).toMatchObject({
      dbBytes: 11743232, freelistPages: 0, pageCount: 4710,
      lastMaintenance: { freedBytes: 7548928, durationMs: 1200 },
    });
    expect(typeof latest().maintenance.lastMaintenance.at).toBe('number');
    transport.of('page')[1].resolve(pagePayload({ maintenance: snapshot }));
    await flush();
    expect(latest().maintenance.dbBytes).toBe(11743232);
    controller.stop();
  });

  it('pending 期间到达的 page 不覆盖维护字段；失败记错误并保留快照', async () => {
    const transport = makeMaintenanceTransport();
    const { controller, latest } = startController({ transport });
    controller.start();
    transport.of('page')[0].resolve(pagePayload({ maintenance: snapshot }));
    await flush();
    controller.runMaintenance();
    controller.retry();
    transport.of('page')[1].resolve(pagePayload({
      maintenance: { dbBytes: 1, freelistPages: 0, pageCount: 1, lastMaintenance: null },
    }));
    await flush();
    expect(latest().maintenance).toEqual(snapshot);
    expect(latest().maintenancePending).toBe(true);
    transport.maintenanceCalls[0].reject(statsErrorLike('STORE_BUSY', '数据库正忙', true));
    await flush();
    expect(latest().maintenancePending).toBe(false);
    expect(latest().maintenanceResult).toBeNull();
    expect(latest().maintenanceError).toMatchObject({ code: 'STORE_BUSY', message: '数据库正忙' });
    expect(latest().maintenance).toEqual(snapshot);
    controller.stop();
  });

  it('字段缺失时快照保持未知；stop 后信号中止且在途成功结果失效', async () => {
    const transport = makeMaintenanceTransport();
    const { controller, latest } = startController({ transport });
    controller.start();
    transport.of('page')[0].resolve(pagePayload({}));
    await flush();
    expect(latest().maintenance).toBeUndefined();
    controller.runMaintenance();
    const signal = transport.maintenanceCalls[0].opts.signal;
    controller.stop();
    expect(signal.aborted).toBe(true);
    transport.maintenanceCalls[0].resolve(result);
    await flush();
    expect(latest().maintenanceResult).toBeNull();
    expect(latest().maintenance).toBeUndefined();
  });
});

describe('设置二级视图（全局页）', () => {
  function openSettings(rt: any) {
    const entry = findButtons(rt.tree).find((b: any) => b.props?.['aria-label'] === '打开设置');
    expect(entry).toBeDefined();
    entry.props.onClick();
  }

  function thresholdInput(tree: any) {
    return findInputs(tree).find((input: any) => input.props?.['aria-label'] === '提醒阈值（k tokens）');
  }

  function saveButton(tree: any) {
    return findButtons(tree).find((b: any) => treeText(b) === '保存阈值');
  }

  async function readyGlobal(s: any, payload: any = {}) {
    s.mountGlobal();
    await settle(s.rt);
    reply(s.transport.of('page')[0], pagePayload({ compressionEnabled: true, growthTokens: 50000, ...payload }));
    await settle(s.rt);
  }

  it('进入设置：返回统计、开关卡、阈值卡三块与卡内脚注三条在位', async () => {
    const s = setupUi();
    await readyGlobal(s);
    const entry = findButtons(s.rt.tree).find((b: any) => b.props?.['aria-label'] === '打开设置');
    expect(entry).toBeDefined();
    expect(treeText(entry)).toContain('设置');
    expect(entry.props.className).toContain('is-on-dark');
    openSettings(s.rt);
    await settle(s.rt);
    const text = treeText(s.rt.tree);
    expect(text).toContain('返回统计');
    expect(findButtons(s.rt.tree).some((b: any) => b.props?.role === 'switch')).toBe(true);
    expect(thresholdInput(s.rt.tree)).toBeDefined();
    expect(text).toContain('5–1000');
    expect(text).toContain('自动下调');
    expect(text).toContain('保留');
    expect(text).toContain('下一轮');
    // 脚注必须收进阈值卡（设置页是整体设置页）：旧页面级脚注类零残留、卡外不再单独挂
    const notes = findByClass(s.rt.tree, 'strata-threshold-notes');
    expect(notes).toHaveLength(1);
    expect(findByClass(s.rt.tree, 'strata-settings-foot')).toHaveLength(0);
    const thresholdCard = findByClass(s.rt.tree, 'strata-settings-card')
      .find((c: any) => treeText(c).includes('上下文增长提醒阈值'));
    expect(thresholdCard).toBeDefined();
    expect(findByClass(thresholdCard, 'strata-threshold-notes')).toHaveLength(1);
    expect(treeText(notes[0])).toContain('自动下调');
    expect(treeText(notes[0])).toContain('下一轮');
    expect(findButtons(s.rt.tree).some((b: any) => treeText(b) === '50k')).toBe(true);
    expect(findButtons(s.rt.tree).some((b: any) => treeText(b) === '100k')).toBe(true);
    expect(findButtons(s.rt.tree).some((b: any) => treeText(b).includes('恢复默认'))).toBe(true);
    const wrappers = findByClass(s.rt.tree, 'strata-settings-cards');
    expect(wrappers).toHaveLength(1);
    const wrapText = treeText(wrappers[0]);
    expect(wrapText).toContain('插件压缩');
    expect(wrapText).toContain('上下文增长提醒阈值');
    s.rt.unmount();
  });

  it('阈值解析：12.5k 保存为 12500；当前值预填为 k', async () => {
    const s = setupUi();
    await readyGlobal(s);
    openSettings(s.rt);
    await settle(s.rt);
    const input = thresholdInput(s.rt.tree);
    expect(input.props.value).toBe('50');
    input.props.onChange({ target: { value: '12.5' } });
    await settle(s.rt);
    saveButton(s.rt.tree).props.onClick();
    await settle(s.rt);
    const call = s.transport.calls.find((c: any) => c.url.endsWith('/api/context-strata/settings'));
    expect(call).toBeDefined();
    expect(call.body).toEqual({ contractVersion: 1, growthTokens: 12500 });
    s.rt.unmount();
  });

  it('越界与非数字不发请求并红字', async () => {
    const s = setupUi();
    await readyGlobal(s);
    openSettings(s.rt);
    await settle(s.rt);
    const input = thresholdInput(s.rt.tree);
    input.props.onChange({ target: { value: '4' } });
    await settle(s.rt);
    saveButton(s.rt.tree).props.onClick();
    await settle(s.rt);
    expect(s.transport.calls.some((c: any) => c.url.endsWith('/settings'))).toBe(false);
    expect(treeText(s.rt.tree)).toContain('5–1000');
    const input2 = thresholdInput(s.rt.tree);
    input2.props.onChange({ target: { value: 'abc' } });
    await settle(s.rt);
    saveButton(s.rt.tree).props.onClick();
    await settle(s.rt);
    expect(s.transport.calls.some((c: any) => c.url.endsWith('/settings'))).toBe(false);
    s.rt.unmount();
  });

  it('保存 pending 期间保存按钮与输入禁用；成功反馈条定时消失', async () => {
    const timers = makeTimers();
    const s = setupUi({ timers });
    await readyGlobal(s);
    openSettings(s.rt);
    await settle(s.rt);
    const input = thresholdInput(s.rt.tree);
    input.props.onChange({ target: { value: '80' } });
    await settle(s.rt);
    saveButton(s.rt.tree).props.onClick();
    await settle(s.rt);
    expect(saveButton(s.rt.tree).props.disabled).toBe(true);
    expect(thresholdInput(s.rt.tree).props.disabled).toBe(true);
    const call = s.transport.calls.find((c: any) => c.url.endsWith('/settings'));
    reply(call, { contractVersion: 1, status: 'ok', compressionEnabled: true, growthTokens: 80000, changed: true });
    await settle(s.rt);
    expect(treeText(s.rt.tree)).toContain('已保存');
    timers.advance(3000);
    await settle(s.rt);
    expect(treeText(s.rt.tree)).not.toContain('已保存');
    s.rt.unmount();
  });

  it('恢复默认写 50000', async () => {
    const s = setupUi();
    await readyGlobal(s, { growthTokens: 100000 });
    openSettings(s.rt);
    await settle(s.rt);
    const restore = findButtons(s.rt.tree).find((b: any) => treeText(b).includes('恢复默认'));
    restore.props.onClick();
    await settle(s.rt);
    const call = s.transport.calls.find((c: any) => c.url.endsWith('/settings'));
    expect(call).toBeDefined();
    expect(call.body).toEqual({ contractVersion: 1, growthTokens: 50000 });
    s.rt.unmount();
  });

  it('阈值保存成功后输入框回填为已保存值的 k 记法（编辑标记复位）', async () => {
    const s = setupUi();
    await readyGlobal(s);
    openSettings(s.rt);
    await settle(s.rt);
    const input = thresholdInput(s.rt.tree);
    input.props.onChange({ target: { value: '80.0' } });
    await settle(s.rt);
    saveButton(s.rt.tree).props.onClick();
    await settle(s.rt);
    const call = s.transport.calls.find((c: any) => c.url.endsWith('/settings'));
    expect(call).toBeDefined();
    expect(call.body).toEqual({ contractVersion: 1, growthTokens: 80000 });
    reply(call, { contractVersion: 1, status: 'ok', compressionEnabled: true, growthTokens: 80000, changed: true });
    await settle(s.rt);
    expect(thresholdInput(s.rt.tree).props.value).toBe('80');
    s.rt.unmount();
  });

  it('stats 未就绪时入口在位但保存禁用且当前值不预填', async () => {
    const s = setupUi();
    s.mountGlobal();
    await settle(s.rt);
    openSettings(s.rt);
    await settle(s.rt);
    expect(thresholdInput(s.rt.tree)).toBeDefined();
    expect(thresholdInput(s.rt.tree).props.value ?? '').toBe('');
    expect(saveButton(s.rt.tree).props.disabled).toBe(true);
    s.rt.unmount();
  });

  function maintenanceButton(tree: any) {
    return findButtons(tree).find((b: any) => treeText(b) === '优化并瘦身数据库' || treeText(b) === '维护中…');
  }

  function byRole(tree: any, role: string) {
    const out: any[] = [];
    (function walk(node: any) {
      if (node === null || node === undefined || typeof node !== 'object') return;
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node.props && node.props.role === role) out.push(node);
      walk(node.props?.children);
    })(tree);
    return out;
  }

  const maintSnapshot = { dbBytes: 19292160, freelistPages: 1130, pageCount: 4710, lastMaintenance: null };
  const maintSnapshotDone = {
    dbBytes: 19292160, freelistPages: 1130, pageCount: 4710,
    lastMaintenance: { at: new Date(2026, 11, 23, 15, 2, 0).getTime(), freedBytes: 7549747, durationMs: 1200 },
  };

  it('维护卡状态行三态（已知/从未维护/上次维护），字段缺失显示未知且按钮禁用', async () => {
    const s1 = setupUi();
    await readyGlobal(s1);
    openSettings(s1.rt);
    await settle(s1.rt);
    expect(treeText(s1.rt.tree)).toContain('数据库维护');
    expect(treeText(s1.rt.tree)).toContain('数据库状态未知');
    expect(maintenanceButton(s1.rt.tree).props.disabled).toBe(true);
    s1.rt.unmount();

    const s2 = setupUi();
    await readyGlobal(s2, { maintenance: maintSnapshot });
    openSettings(s2.rt);
    await settle(s2.rt);
    expect(treeText(s2.rt.tree)).toContain('库大小 18.4 MB · 空闲页 24% · 尚未维护');
    expect(maintenanceButton(s2.rt.tree).props.disabled).toBe(false);
    s2.rt.unmount();

    const s3 = setupUi();
    await readyGlobal(s3, { maintenance: maintSnapshotDone });
    openSettings(s3.rt);
    await settle(s3.rt);
    expect(treeText(s3.rt.tree)).toContain('上次维护 2026-12-23 15:02，释放 7.2 MB');
    s3.rt.unmount();
  });

  it('确认条展开逐字文案与低空闲收益提示，取消零副作用', async () => {
    const s = setupUi();
    await readyGlobal(s, { maintenance: { dbBytes: 19292160, freelistPages: 100, pageCount: 4710, lastMaintenance: null } });
    openSettings(s.rt);
    await settle(s.rt);
    maintenanceButton(s.rt.tree).props.onClick();
    await settle(s.rt);
    const text = treeText(s.rt.tree);
    expect(text).toContain('整库重写');
    expect(text).toContain('刷新查询统计');
    expect(text).toContain('排队等待数秒');
    expect(text).toContain('建议先暂停当前会话以免当前回合等待');
    expect(text).toContain('空闲空间较少，本次主要收益是刷新查询统计');
    findButtons(s.rt.tree).find((b: any) => treeText(b) === '取消').props.onClick();
    await settle(s.rt);
    expect(treeText(s.rt.tree)).not.toContain('建议先暂停当前会话');
    expect(s.transport.calls.some((c: any) => c.url.endsWith('/maintenance'))).toBe(false);
    s.rt.unmount();
  });

  it('执行中按钮「维护中…」禁用且阈值/开关仍可用；成功结果行文案与状态行更新', async () => {
    const s = setupUi();
    await readyGlobal(s, { maintenance: maintSnapshot });
    openSettings(s.rt);
    await settle(s.rt);
    maintenanceButton(s.rt.tree).props.onClick();
    await settle(s.rt);
    findButtons(s.rt.tree).find((b: any) => treeText(b) === '开始维护').props.onClick();
    await settle(s.rt);
    const pendingBtn = maintenanceButton(s.rt.tree);
    expect(treeText(pendingBtn)).toBe('维护中…');
    expect(pendingBtn.props.disabled).toBe(true);
    expect(saveButton(s.rt.tree).props.disabled).toBe(false);
    expect(findButtons(s.rt.tree).find((b: any) => b.props?.role === 'switch').props.disabled).toBe(false);
    const call = s.transport.calls.find((c: any) => c.url.endsWith('/maintenance'));
    expect(call).toBeDefined();
    expect(call.body).toEqual({ contractVersion: 1 });
    reply(call, {
      contractVersion: 1, status: 'ok', vacuum: 'done', checkpoint: 'merged', optimize: 'done',
      beforeBytes: 19292160, afterBytes: 11743232, freedBytes: 7548928, freedPages: 1130, durationMs: 1200,
    });
    await settle(s.rt);
    const statusRows = byRole(s.rt.tree, 'status').filter((n: any) => treeText(n).includes('完成'));
    expect(statusRows).toHaveLength(1);
    expect(treeText(statusRows[0])).toBe('完成，用时 1.2 s：18.4 MB → 11.2 MB，释放 7.2 MB。');
    expect(treeText(s.rt.tree)).toContain('库大小 11.2 MB · 空闲页 0%');
    expect(maintenanceButton(s.rt.tree).props.disabled).toBe(false);
    s.rt.unmount();
  });

  it('空转文案与 optimize 失败附句', async () => {
    const s = setupUi();
    await readyGlobal(s, { maintenance: maintSnapshot });
    openSettings(s.rt);
    await settle(s.rt);
    maintenanceButton(s.rt.tree).props.onClick();
    await settle(s.rt);
    findButtons(s.rt.tree).find((b: any) => treeText(b) === '开始维护').props.onClick();
    await settle(s.rt);
    reply(s.transport.calls.find((c: any) => c.url.endsWith('/maintenance')), {
      contractVersion: 1, status: 'ok', vacuum: 'skipped-clean', checkpoint: 'merged', optimize: 'done',
      beforeBytes: 19292160, afterBytes: 19292160, freedBytes: 0, freedPages: 0, durationMs: 300,
    });
    await settle(s.rt);
    expect(treeText(s.rt.tree)).toContain('库已紧凑，仅刷新了查询统计，用时 0.3 s。');
    s.rt.unmount();

    const s2 = setupUi();
    await readyGlobal(s2, { maintenance: maintSnapshot });
    openSettings(s2.rt);
    await settle(s2.rt);
    maintenanceButton(s2.rt.tree).props.onClick();
    await settle(s2.rt);
    findButtons(s2.rt.tree).find((b: any) => treeText(b) === '开始维护').props.onClick();
    await settle(s2.rt);
    reply(s2.transport.calls.find((c: any) => c.url.endsWith('/maintenance')), {
      contractVersion: 1, status: 'ok', vacuum: 'done', checkpoint: 'merged', optimize: 'failed',
      beforeBytes: 19292160, afterBytes: 11743232, freedBytes: 7548928, freedPages: 1130, durationMs: 1200,
    });
    await settle(s2.rt);
    expect(treeText(s2.rt.tree)).toContain('完成，用时 1.2 s：18.4 MB → 11.2 MB，释放 7.2 MB。统计刷新失败，可稍后重试（瘦身已完成）。');
    s2.rt.unmount();
  });

  it('失败四分型文案、通用错误码摘要、不支持后按钮保持禁用', async () => {
    const cases = [
      { code: 'STORE_BUSY', message: '数据库正忙', retryable: true, text: '数据库正忙，可能有其它连接正在读取或另一进程打开了库；稍后重试。' },
      { code: 'MAINTENANCE_IN_PROGRESS', message: '维护正在执行中', retryable: true, text: '维护正在进行中。' },
      { code: 'STORE_DISK_FULL', message: '磁盘空间不足', retryable: false, text: '磁盘空间不足，维护无法完成，请先释放空间后重试。' },
    ];
    async function runCase(errorBody: any, status: number) {
      const s = setupUi();
      await readyGlobal(s, { maintenance: maintSnapshot });
      openSettings(s.rt);
      await settle(s.rt);
      maintenanceButton(s.rt.tree).props.onClick();
      await settle(s.rt);
      findButtons(s.rt.tree).find((b: any) => treeText(b) === '开始维护').props.onClick();
      await settle(s.rt);
      reply(s.transport.calls.find((x: any) => x.url.endsWith('/maintenance')), errorBody, status);
      await settle(s.rt);
      return s;
    }
    for (const c of cases) {
      const s = await runCase(
        { contractVersion: 1, status: 'error', error: { code: c.code, message: c.message, retryable: c.retryable } }, 409,
      );
      const alertTexts = byRole(s.rt.tree, 'alert').map((n: any) => treeText(n));
      expect(alertTexts).toContain(c.text);
      expect(maintenanceButton(s.rt.tree).props.disabled).toBe(false);
      s.rt.unmount();
    }
    const sGeneric = await runCase(
      { contractVersion: 1, status: 'error', error: { code: 'STORE_FAILED', message: '维护响应构造异常', retryable: false } }, 409,
    );
    const genericTexts = byRole(sGeneric.rt.tree, 'alert').map((n: any) => treeText(n));
    expect(genericTexts.some((t: string) => t.includes('维护响应构造异常') && t.includes('STORE_FAILED'))).toBe(true);
    sGeneric.rt.unmount();

    const s404 = await runCase({}, 404);
    const alertTexts404 = byRole(s404.rt.tree, 'alert').map((n: any) => treeText(n));
    expect(alertTexts404).toContain('当前宿主不支持数据库维护，请升级宿主后重试。');
    expect(maintenanceButton(s404.rt.tree).props.disabled).toBe(true);
    s404.rt.unmount();
  });
});

describe('双注册门控与注销', () => {
  it('双注册门控矩阵：declared 集合决定 main/panel 注册，conversation.view 恒注册', () => {
    for (const row of [
      { declared: ['conversation.view'], main: false, panel: false },
      { declared: ['conversation.view', 'main'], main: true, panel: false },
      { declared: ['conversation.view', 'sidebar.panellist'], main: false, panel: true },
    ]) {
      const { registrations } = setupUi({ slots: { declared: row.declared } });
      expect(registrations.some((r: any) => r.name === 'main')).toBe(row.main);
      expect(registrations.some((r: any) => r.name === 'sidebar.panellist')).toBe(row.panel);
      expect(registrations.some((r: any) => r.name === 'conversation.view')).toBe(true);
    }
  });

  it('main 注册抛错只停本门，侧栏入口与会话页签照常（宿主失败停用语义）', () => {
    const { registrations } = setupUi({ slots: { failRegister: 'main' } });
    expect(registrations.some((r: any) => r.name === 'main')).toBe(false);
    expect(registrations.some((r: any) => r.name === 'sidebar.panellist')).toBe(true);
    expect(registrations.some((r: any) => r.name === 'conversation.view')).toBe(true);
  });

  it('声明就绪时 main 与 panellist 双注册同形', () => {
    const { registrations } = setupUi();
    const main = registrations.find((r: any) => r.name === 'main');
    expect(main).toMatchObject({ name: 'main', key: 'dsh-context-strata' });
    expect(typeof main.target).toBe('function');
    const panel = registrations.find((r: any) => r.name === 'sidebar.panellist');
    expect(panel).toMatchObject({ name: 'sidebar.panellist', id: 'dsh-context-strata', order: 25 });
    expect(panel.label()).toBe('上下文压缩');
    expect(typeof panel.target).toBe('function');
  });

  it('注销时先将当前面板切走再拆 gate；非当前面板不切', () => {
    const log: string[] = [];
    const active = setupUi({ slots: { log, layout: { activePanelId: 'dsh-context-strata' } } });
    for (const cleanup of active.cleanups) cleanup();
    const cutIndex = log.indexOf('selectPanel:null');
    const disposeIndex = log.indexOf('gate-dispose:sidebar.panellist');
    expect(cutIndex).toBeGreaterThanOrEqual(0);
    expect(disposeIndex).toBeGreaterThan(cutIndex);

    const log2: string[] = [];
    const idle = setupUi({ slots: { log: log2, layout: { activePanelId: 'chat' } } });
    for (const cleanup of idle.cleanups) cleanup();
    expect(log2.includes('selectPanel:null')).toBe(false);
  });
});

describe('精确值格式化（fmtExactTokens）', () => {
  it('有限数千分位、非有限回退破折号', () => {
    const t = setupUi().plugin.__strataTest;
    expect(t.fmtExactTokens(1234567)).toBe('1,234,567');
    expect(t.fmtExactTokens(0)).toBe('0');
    expect(t.fmtExactTokens(-1234)).toBe('-1,234');
    expect(t.fmtExactTokens(null)).toBe('—');
    expect(t.fmtExactTokens(undefined)).toBe('—');
    expect(t.fmtExactTokens(Number.NaN)).toBe('—');
  });

  it('全局 hero 大数字 title 补精确值', async () => {
    const s = setupUi();
    s.mountGlobal();
    await settle(s.rt);
    reply(s.transport.of('page')[0], pagePayload({ compressionEnabled: true, growthTokens: 50000 }));
    await settle(s.rt);
    const heroNumber = findByClass(s.rt.tree, 'strata-hero-number')[0];
    expect(heroNumber.props.title).toContain('2,600');
    s.rt.unmount();
  });
});


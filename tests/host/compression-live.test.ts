/**
 * 压缩总开关装配契约（提取优先解包）：installStrata 对 compressionEnabled
 * 的三条装配口径：
 *
 * 1. profile 直写普通布尔 false → 冻结配置初值 false、实时读恒 false；
 * 2. volatile 引用注入（get + Symbol.for 双条件）→ 初值取 get() 当前值、
 *    此后 get() 翻转实时读随动（冻结配置不回写）；
 * 3. 键缺省 → 归一默认 true、实时读恒 true。
 *
 * volatile 探测契约：非布尔 get() 返回值回落 true（与归一默认同口径）。
 *
 * growthTokens 同纪律（第二 volatile 键）：期望外 get() 返回（非数/非正）
 * 经 normalizePluginConfig 单一归一回落默认 50000，与初值口径一致。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Volatile } from '@deepseek-ai/cordis';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installStrata, type StrataInstallation } from '../../src/index.js';

function makeFakeCtx() {
  const handlers = new Map<string, Set<(...args: any[]) => void>>();
  const routes = new Map<string, unknown>();
  const tools = new Map<string, any>();
  const ctx: any = {
    sessionProjections: {
      register: vi.fn(async (definition: any) => ({
        key: definition.key,
        dispose: vi.fn(async () => undefined),
      })),
    },
    connection: {
      fetch: {
        register(route: any) {
          routes.set(route.path, route);
          return () => {
            routes.delete(route.path);
          };
        },
      },
    },
    on(event: string, cb: (...args: any[]) => void) {
      let set = handlers.get(event);
      if (set === undefined) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(cb);
      return () => {
        set!.delete(cb);
      };
    },
    systemPrompt: {
      section() {
        return () => undefined;
      },
    },
    tools: {
      register(tool: any) {
        tools.set(tool.name, tool);
        return () => {
          tools.delete(tool.name);
        };
      },
    },
  };
  return { ctx, handlers, routes, tools };
}

function fakeVolatile(initial: unknown) {
  let current: unknown = initial;
  const ref = {
    get: () => current,
    [Symbol.for('cosmokit.volatile.write')]: () => undefined,
  };
  return {
    ref: ref as unknown as Volatile<boolean>,
    set(value: unknown): void {
      current = value;
    },
  };
}

const dirs: string[] = [];
const active: StrataInstallation[] = [];

function tempStorePath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'strata-live-'));
  dirs.push(dir);
  return join(dir, 'strata.sqlite3');
}

afterEach(async () => {
  for (const inst of active.splice(0).reverse()) {
    await inst.dispose().catch(() => undefined);
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('installStrata：compressionEnabled 提取优先解包', () => {
  it('直写布尔 false：冻结初值 false，实时读恒 false', async () => {
    const { ctx } = makeFakeCtx();
    const inst = await installStrata(ctx, { storePath: tempStorePath(), compressionEnabled: false });
    active.push(inst);
    expect(inst.config.compressionEnabled).toBe(false);
    expect(inst.compressionLive()).toBe(false);
  });

  it('volatile 注入 false：初值 false，get 翻转后实时读随动、冻结配置不变', async () => {
    const { ctx } = makeFakeCtx();
    const live = fakeVolatile(false);
    const inst = await installStrata(ctx, { storePath: tempStorePath(), compressionEnabled: live.ref });
    active.push(inst);
    expect(inst.config.compressionEnabled).toBe(false);
    expect(inst.compressionLive()).toBe(false);
    live.set(true);
    expect(inst.compressionLive()).toBe(true);
    expect(inst.config.compressionEnabled).toBe(false);
    live.set(false);
    expect(inst.compressionLive()).toBe(false);
  });

  it('volatile get 返回非布尔：实时读与初值回落 true（归一默认口径）', async () => {
    const { ctx } = makeFakeCtx();
    const live = fakeVolatile('yes');
    const inst = await installStrata(ctx, { storePath: tempStorePath(), compressionEnabled: live.ref });
    active.push(inst);
    expect(inst.config.compressionEnabled).toBe(true);
    expect(inst.compressionLive()).toBe(true);
  });

  it('键缺省：归一默认 true，实时读 true', async () => {
    const { ctx } = makeFakeCtx();
    const inst = await installStrata(ctx, { storePath: tempStorePath() });
    active.push(inst);
    expect(inst.config.compressionEnabled).toBe(true);
    expect(inst.compressionLive()).toBe(true);
  });
});

describe('installStrata：growthTokens 提取优先解包', () => {
  it('volatile 注入 50000：初值 50000，get 改写后实时读随动、冻结配置不变', async () => {
    const { ctx } = makeFakeCtx();
    const live = fakeVolatile(50000);
    const inst = await installStrata(ctx, {
      storePath: tempStorePath(),
      growthTokens: live.ref as unknown as Volatile<number>,
    });
    active.push(inst);
    expect(inst.config.growthTokens).toBe(50000);
    expect(inst.growthLive()).toBe(50000);
    live.set(120000);
    expect(inst.growthLive()).toBe(120000);
    expect(inst.config.growthTokens).toBe(50000);
  });

  it('volatile get 返回非数/非正：实时读与初值回落默认 50000（归一口径）', async () => {
    const { ctx } = makeFakeCtx();
    const live = fakeVolatile('big');
    const inst = await installStrata(ctx, {
      storePath: tempStorePath(),
      growthTokens: live.ref as unknown as Volatile<number>,
    });
    active.push(inst);
    expect(inst.config.growthTokens).toBe(50000);
    expect(inst.growthLive()).toBe(50000);
    live.set(-1);
    expect(inst.growthLive()).toBe(50000);
  });

  it('直写 80000：冻结初值 80000，实时读恒 80000', async () => {
    const { ctx } = makeFakeCtx();
    const inst = await installStrata(ctx, { storePath: tempStorePath(), growthTokens: 80000 });
    active.push(inst);
    expect(inst.config.growthTokens).toBe(80000);
    expect(inst.growthLive()).toBe(80000);
  });

  it('键缺省：归一默认 50000，实时读 50000', async () => {
    const { ctx } = makeFakeCtx();
    const inst = await installStrata(ctx, { storePath: tempStorePath() });
    active.push(inst);
    expect(inst.config.growthTokens).toBe(50000);
    expect(inst.growthLive()).toBe(50000);
  });
});

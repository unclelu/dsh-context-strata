/**
 * 分层 import 图锁定测试。
 *
 * 规则唯一来源：docs/superpowers/specs/2026-12-22-structure-refactor-design.md
 * 「目标层序与依赖规则」表。扫描 src 下全部 .ts 与 .mjs（含 workers 与
 * core/stats-model.mjs），export ... from 计边，相对 specifier 按目标路径首段
 * 目录归类并剥 .js/.mjs 后缀；import type（含内联全 type 的具名 import）与值
 * import 分别判边。例外清单只许收缩：新增例外须删旧条或经设计修订登记。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');

type EdgeKind = 'type' | 'value';

type Edge = {
  readonly fromFile: string; // src 相对 posix 路径
  readonly fromLayer: string;
  readonly specifier: string;
  readonly kind: EdgeKind;
};

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) listSourceFiles(p, out);
    else if (/\.(ts|mjs)$/.test(name)) out.push(p);
  }
  return out;
}

function layerOf(relPosix: string): string {
  const first = relPosix.split('/')[0];
  return relPosix.includes('/') ? first : 'root';
}

/** 目标相对 src 根的 posix 路径（剥 .js/.mjs/.ts 后缀）；根目录文件归 root 层并保留文件名。 */
function resolveTarget(fromRel: string, specifier: string): string {
  const fromDir = dirname(fromRel).replaceAll('\\', '/');
  const joined = fromDir === '.' ? specifier : `${fromDir}/${specifier}`;
  const parts: string[] = [];
  for (const part of joined.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/').replace(/\.(js|mjs|ts)$/, '');
}

function clauseIsTypeOnly(clause: string): boolean {
  const c = clause.trim();
  if (/^type\b/.test(c)) return true;
  const named = c.match(/\{([^}]*)\}/);
  if (!named) return false; // 默认/命名空间 import 必为值边
  const withoutNamed = c.replace(named[0], '').replace(/,/g, '').trim();
  if (withoutNamed !== '') return false; // 有默认导入混入
  const members = named[1].split(',').map((s) => s.trim()).filter(Boolean);
  return members.length > 0 && members.every((m) => /^type\s+/.test(m) || /^type\s*\{/.test(m));
}

const FROM_RE =
  /(?:^|\n)[ \t]*(import|export)\s+(type\s+)?([^'"`;]*?)\s+from\s*['"`]([^'"`]+)['"`]|(?:^|\n)[ \t]*import\s*['"`]([^'"`]+)['"`]|\bimport\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/g;

function collectEdges(): Edge[] {
  const edges: Edge[] = [];
  for (const abs of listSourceFiles(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, abs).replaceAll('\\', '/');
    const text = readFileSync(abs, 'utf8');
    FROM_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FROM_RE.exec(text))) {
      const specifier = m[4] ?? m[5] ?? m[6];
      if (!specifier) continue;
      const isSideEffectOrDynamic = m[4] === undefined;
      const typeOnly =
        !isSideEffectOrDynamic && (m[2] !== undefined || clauseIsTypeOnly(m[3] ?? ''));
      edges.push({
        fromFile: rel,
        fromLayer: layerOf(rel),
        specifier,
        kind: typeOnly ? 'type' : 'value',
      });
    }
  }
  return edges;
}

const EDGES = collectEdges();

// —— 例外清单（只许收缩）——————————————————————————————————————————————
// 1. host→stats 仅 import type（规格已登记：读面端口类型，编译后无运行时边）。
// 2. tools/status.ts→config.ts 值边：resolveGrowthMeasurement 纯函数；config 是
//    零项目内 import 的叶子，与 core→config 值边同类（探针实测，规格表外登记于此）。
// 3. tools/append-inputs.ts→dsh-compaction/dsh-llm 值边：CompactionId /
//    compactCheckpointSource / createUserMessage 为宿主包纯构造助手（探针实测登记）。
const EXCEPTIONS: ReadonlyArray<{
  readonly fromFile: string;
  readonly specifierPrefix: string;
  // 例外只豁免声明过的边型：例外 1 是类型边，改成值 import 立即被层序表与环检测抓住；
  // 例外 2/3 是值边。边型不符的同前缀边不再整条跳过。
  readonly kind: EdgeKind;
  readonly note: string;
}> = [
  { fromFile: 'host/stats-route.ts', specifierPrefix: '../stats/', kind: 'type', note: 'host→stats 仅 import type（例外 1）' },
  { fromFile: 'tools/status.ts', specifierPrefix: '../config.js', kind: 'value', note: 'tools/status→config 值边（例外 2）' },
  { fromFile: 'tools/append-inputs.ts', specifierPrefix: '@deepseek-ai/', kind: 'value', note: 'tools/append-inputs→dsh-* 值边（例外 3）' },
];

function exceptionFor(edge: Edge): boolean {
  for (const e of EXCEPTIONS) {
    if (e.fromFile === edge.fromFile && e.kind === edge.kind && edge.specifier.startsWith(e.specifierPrefix)) {
      return true;
    }
  }
  return false;
}

// —— 层序表（逐行转录规格）——————————————————————————————————————————
// allowedInternal: 目标层 → 允许的边型（'any' | 'type'）。根目录文件以文件名
// （剥后缀）为键归类：config / config-schema / runtime / index。
const LAYER_RULES: Record<string, { readonly internal: Readonly<Record<string, 'any' | 'type'>> }> = {
  core: { internal: { core: 'any', config: 'any' } }, // + prompt/text.ts 单文件，单列断言
  prompt: { internal: { prompt: 'any', config: 'type' } },
  contract: { internal: {} },
  store: { internal: { core: 'any', contract: 'any', store: 'any', config: 'type' } },
  ports: { internal: {} },
  host: { internal: { core: 'any', contract: 'any', store: 'any', ports: 'any', host: 'any', config: 'type', stats: 'type' } },
  stats: { internal: { core: 'any', contract: 'any', store: 'any', ports: 'any', stats: 'any', config: 'type' } },
  indexing: { internal: { core: 'any', contract: 'any', store: 'any', ports: 'any', indexing: 'any', config: 'type' } },
  tools: { internal: { core: 'any', host: 'any', store: 'type', prompt: 'any', tools: 'any', runtime: 'any', config: 'type' } },
  root: { internal: {} }, // 组合根不设限，下方单独跳过
};

const NODE_IO = new Set([
  'node:fs', 'node:fs/promises', 'node:child_process', 'node:net', 'node:http',
  'node:https', 'node:dns', 'node:worker_threads', 'node:sqlite', 'node:readline',
]);

function targetLayer(fromFile: string, specifier: string): string {
  const target = resolveTarget(fromFile, specifier); // 如 core/scheduler、config、prompt/text
  const first = target.split('/')[0];
  return target.includes('/') ? first : target; // 根文件以文件名归类
}

describe('分层依赖规则（规格层序表锁定）', () => {
  it('扫描面非空（src 全部 ts/mjs 已纳入）', () => {
    expect(listSourceFiles(SRC_ROOT).length).toBeGreaterThan(50);
    expect(EDGES.length).toBeGreaterThan(50);
  });

  it('config.ts 为叶子（零出边：例外 2 与 core→config 值边的正当性前提；根层其余文件为组合根不设限）', () => {
    const out = EDGES.filter((e) => e.fromFile === 'config.ts');
    expect(out).toEqual([]);
  });

  it('全部相对 import 符合层序表（type/value 分流）', () => {
    const violations: string[] = [];
    for (const edge of EDGES) {
      if (!edge.specifier.startsWith('.')) continue;
      if (edge.fromLayer === 'root') continue; // 组合根不设限
      if (exceptionFor(edge)) continue;
      const target = targetLayer(edge.fromFile, edge.specifier);
      // core→prompt 仅许 prompt/text.ts 一文件
      if (edge.fromLayer === 'core' && target === 'prompt') {
        if (resolveTarget(edge.fromFile, edge.specifier) !== 'prompt/text') {
          violations.push(`${edge.fromFile} → ${edge.specifier}（core 仅许 prompt/text.ts）`);
        }
        continue;
      }
      const allow = LAYER_RULES[edge.fromLayer]?.internal[target];
      if (!allow) {
        violations.push(`${edge.fromFile} → ${edge.specifier}（${edge.fromLayer} 不许 import ${target}）`);
      } else if (allow === 'type' && edge.kind !== 'type') {
        violations.push(`${edge.fromFile} → ${edge.specifier}（${edge.fromLayer}→${target} 仅限 import type）`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('外部依赖分层：dsh-* 值边仅 host/root 与登记例外，core 禁 node IO，contract 仅 zod', () => {
    const violations: string[] = [];
    for (const edge of EDGES) {
      const spec = edge.specifier;
      if (spec.startsWith('.')) continue;
      const isDsh = spec.startsWith('@deepseek-ai/');
      if (edge.fromLayer === 'root' || edge.fromLayer === 'host') continue;
      if (exceptionFor(edge)) continue;
      if (edge.fromLayer === 'contract' && spec !== 'zod') {
        violations.push(`${edge.fromFile} → ${spec}（contract 仅许 zod）`);
        continue;
      }
      if (edge.fromLayer === 'ports') {
        if (isDsh && edge.kind !== 'type') violations.push(`${edge.fromFile} → ${spec}（ports 对 dsh-* 仅许 import type）`);
        else if (spec.startsWith('node:') && spec !== 'node:crypto') violations.push(`${edge.fromFile} → ${spec}（ports 的 node 仅许 node:crypto）`);
        else if (!isDsh && !spec.startsWith('node:')) violations.push(`${edge.fromFile} → ${spec}（ports 外部面越界）`);
        continue;
      }
      if (isDsh) {
        violations.push(`${edge.fromFile} → ${spec}（${edge.fromLayer} 禁 dsh-* 值/类型边，宿主解释归 host）`);
        continue;
      }
      if (edge.fromLayer === 'core' && NODE_IO.has(spec)) {
        violations.push(`${edge.fromFile} → ${spec}（core 禁 node IO）`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('core/stats-model.mjs 仅许同目录 .mjs 与 node（规格单列口径）', () => {
    const violations: string[] = [];
    for (const edge of EDGES) {
      if (edge.fromFile !== 'core/stats-model.mjs') continue;
      if (!edge.specifier.startsWith('.')) {
        if (!edge.specifier.startsWith('node:')) violations.push(`core/stats-model.mjs → ${edge.specifier}`);
      } else if (!edge.specifier.startsWith('./') || !edge.specifier.endsWith('.mjs')) {
        violations.push(`core/stats-model.mjs → ${edge.specifier}（仅同目录 .mjs）`);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe('目录级无环（值边；host→stats 类型边不计环）', () => {
  it('层图无环', () => {
    const graph = new Map<string, Set<string>>();
    const add = (a: string, b: string) => {
      if (a === b) return;
      if (!graph.has(a)) graph.set(a, new Set());
      graph.get(a)!.add(b);
    };
    const nodeOfFile = (rel: string): string =>
      rel.includes('/') ? rel.split('/')[0] : rel.replace(/\.(ts|mjs)$/, '');
    for (const edge of EDGES) {
      if (edge.kind !== 'value' || !edge.specifier.startsWith('.')) continue;
      const target = resolveTarget(edge.fromFile, edge.specifier);
      const targetNode = target.includes('/') ? target.split('/')[0] : target;
      add(nodeOfFile(edge.fromFile), targetNode);
    }
    // DFS 三色找环
    const state = new Map<string, number>();
    const stack: string[] = [];
    let cycle: string[] | null = null;
    const visit = (node: string): void => {
      if (cycle) return;
      state.set(node, 1);
      stack.push(node);
      for (const next of graph.get(node) ?? []) {
        if (!graph.has(next) && !(graph.get(next)?.size)) {
          // 叶子节点无出边，仍登记以便状态推进
          if (!graph.has(next)) graph.set(next, new Set());
        }
        const s = state.get(next) ?? 0;
        if (s === 1) {
          cycle = [...stack.slice(stack.indexOf(next)), next];
          return;
        }
        if (s === 0) visit(next);
        if (cycle) return;
      }
      stack.pop();
      state.set(node, 2);
    };
    for (const node of graph.keys()) {
      if ((state.get(node) ?? 0) === 0) visit(node);
      if (cycle) break;
    }
    expect(cycle).toBeNull();
  });

  it('例外清单三条均仍有现行边（防僵尸例外：边消失须同删条目）', () => {
    for (const e of EXCEPTIONS) {
      const alive = EDGES.some(
        (edge) =>
          e.fromFile === edge.fromFile && edge.specifier.startsWith(e.specifierPrefix) && e.kind === edge.kind,
      );
      expect(alive, `${e.note}：例外已无现行边，应删除`).toBe(true);
    }
  });
});

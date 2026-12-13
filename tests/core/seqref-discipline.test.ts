/**
 * seq 记号纪律扫描（2026-12-13 seq 记号统一设计 I2/I3）。
 *
 * 防的不是「有没有人写 seq 字样」，而是两件事：
 * - I2：`span A..B` 是范围描述，**必须带计数**（`nodes=N` 或 `seqs=N`），否则又回到
 *   「范围冒充成员集合」的病灶；
 * - I3：`seq A..B` / `seq [A,B]` 这类成员集合文案只有一个出口，`seqref.ts` 之外不许
 *   々自己拼首末跨度——病灶正是 identity.ts 与 render.ts 各写一份模板。
 *
 * 判据（顺序敏感，不是「同时出现」）：
 * - seq 侧：某处 `seq ` 之后出现 `..`，且该 `seq ` 不以 `event ` 作前缀（事件 seq 是
 *   连续编号，允许跨度；节点 seq 才受约束）→ 命中。白名单只有 `src/core/seqref.ts`。
 * - span 侧：某处 `span ` 之后到字面量结尾既无 `nodes=` 也无 `seqs=` → 命中。白名单
 *   同上；另有两处**按文件登记**的例外（`SPAN_EXEMPT`）：那里的 `span` 指 surface 位置
 *   跨度 / 宿主 replace span，不是 seq 记号。
 *
 * **本测试能防什么、防不住什么（2026-12-13 加固，对抗性审查后如实登记）**：
 * - 能防：字符串与模板里的**正写形态**，包括注释被剥掉后不计数；
 * - 防不住：拆成几段拼出来的跨度（`'seq ' + a + '..' + b`、`['seq',a,'..',b].join(' ')`）
 *   与 `seqref.ts` 内部实现本身——文本判据看不见拼接，要看得见就得解析语法树。
 * - 为什么不用 AST：本仓库的 typescript 是 7.0.2（原生编译器），其 JS 包只导出
 *   `version`/`versionMajorMinor`，没有 `createSourceFile`（实测
 *   `Object.keys(require('typescript'))` 只有两项）。因此用「注释剥离器 + 文本判据」。
 *   拼接线上的防线是代码评审，不是这条测试。
 */
// @ts-ignore -- no Node types in project lib; node:fs/node:path exist at runtime only
import { readFileSync, readdirSync } from 'node:fs';
// @ts-ignore -- 同上
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// 项目 lib 无 Node 类型：按 tests/live/long-task.test.ts 的先例从 globalThis 取 process
const CWD = (globalThis as { process?: { cwd(): string } }).process?.cwd() ?? '.';
const SRC_ROOT = join(CWD, 'src');
const SINGLE_EXIT = 'src/core/seqref.ts';

/** `span` 不是 seq 记号的两处：surface 位置跨度与宿主 replace span（见各文件上文注释）。 */
const SPAN_EXEMPT = new Set(['src/core/projection.ts', 'src/core/txbuilder.ts']);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

const relOf = (file: string): string => relative(CWD, file).split('\\').join('/');

/**
 * 抽出源码里的字符串/模板字面量内容（跳过注释），一个元素 = 一个字面量。
 *
 * 必须按字面量切分而不是整文件扫：`seq ` 与 `..` 若跨两个字符串就算命中，
 * 会把 `(b1..b3) starts at seq ${n}` 之外的无辜拼接判成违规（实测 gates.ts 的
 * 单值事件 seq 与 compress.ts 的描述句会被后文的 `..` 污染）。也不解析 `${}`
 * 嵌套——模板内的单引号按普通字符处理，只有反引号收尾。
 */
function stringTexts(content: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < content.length) {
    const ch = content[i] as string;
    const next = content[i + 1];
    if (ch === '/' && next === '/') {
      const end = content.indexOf('\n', i);
      if (end < 0) break;
      i = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = content.indexOf('*/', i + 2);
      i = end < 0 ? content.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let j = i + 1;
      let text = '';
      while (j < content.length) {
        const c = content[j] as string;
        if (c === '\\') {
          text += c + (content[j + 1] ?? '');
          j += 2;
          continue;
        }
        if (c === quote) break;
        text += c;
        j += 1;
      }
      out.push(text);
      i = j + 1;
      continue;
    }
    i += 1;
  }
  return out;
}

/** 剥掉注释、保留代码与字面量原文（import 面断言用；模板里的 `//` 不当注释）。 */
function stripComments(content: string): string {
  let out = '';
  let i = 0;
  while (i < content.length) {
    const ch = content[i] as string;
    const next = content[i + 1];
    if (ch === '/' && next === '/') {
      const end = content.indexOf('\n', i);
      if (end < 0) break;
      out += ' ';
      i = end;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = content.indexOf('*/', i + 2);
      out += ' ';
      i = end < 0 ? content.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += ch;
      let j = i + 1;
      while (j < content.length) {
        const c = content[j] as string;
        if (c === '\\') {
          out += c + (content[j + 1] ?? '');
          j += 2;
          continue;
        }
        out += c;
        j += 1;
        if (c === quote) break;
      }
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 真实的 `import … from 'x'` 声明里的模块说明符（只认代码，注释先剥掉）。 */
function importedModules(content: string): string[] {
  const code = stripComments(content);
  const out: string[] = [];
  const re = /(?:^|\n)[ \t]*import\b[^;]*?from[ \t]*['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) out.push(m[1] as string);
  return out;
}

/** 判据实现（单点，测试与被测概念一一对应）：命中时给出上下文，便于定位修复。 */
function findViolation(text: string): string | null {
  let idx = text.indexOf('seq ');
  while (idx >= 0) {
    const tail = text.slice(idx + 'seq '.length);
    const isEventSeq = text.slice(Math.max(0, idx - 'event '.length), idx).endsWith('event ');
    if (tail.includes('..') && !isEventSeq) {
      return text.slice(Math.max(0, idx - 60), idx + 60).replace(/\s+/g, ' ');
    }
    idx = text.indexOf('seq ', idx + 'seq '.length);
  }
  return null;
}

/** I2：`span A..B` 后必须有计数（`nodes=` 或 `seqs=`），否则又是「范围冒充集合」。
 *  只认真的构出范围（同一字面量里 `span ` 之后还有 `..`）的写法——散文里出现 `span`
 *  一词不算（实测「no span here」这类英文说明不该被判红）。 */
function findBareSpan(text: string): string | null {
  let idx = text.indexOf('span ');
  while (idx >= 0) {
    const tail = text.slice(idx + 'span '.length);
    if (tail.includes('..') && !tail.includes('nodes=') && !tail.includes('seqs=')) {
      return text.slice(Math.max(0, idx - 40), idx + 60).replace(/\s+/g, ' ');
    }
    idx = text.indexOf('span ', idx + 'span '.length);
  }
  return null;
}

function violates(text: string): boolean {
  return findViolation(text) !== null;
}

function bareSpan(text: string): boolean {
  return findBareSpan(text) !== null;
}

function scan(content: string): { hit: boolean; where: string | null } {
  for (const literal of stringTexts(content)) {
    const where = findViolation(literal);
    if (where !== null) return { hit: true, where };
  }
  return { hit: false, where: null };
}

function scanSpan(content: string): { hit: boolean; where: string | null } {
  for (const literal of stringTexts(content)) {
    const where = findBareSpan(literal);
    if (where !== null) return { hit: true, where };
  }
  return { hit: false, where: null };
}

const hits = (content: string): boolean => scan(content).hit;

describe('seq 记号唯一出口（静态扫描）', () => {
  it('src 全量扫描：自建 seq 跨度模板只允许出现在 seqref.ts', () => {
    const offenders: string[] = [];
    let seqrefHit = false;
    for (const file of sourceFiles(SRC_ROOT)) {
      const rel = relOf(file);
      const where = scan(readFileSync(file, 'utf8')).where;
      if (where === null) continue;
      if (rel === SINGLE_EXIT) seqrefHit = true;
      else offenders.push(`${rel} :: ${where}`);
    }
    expect(offenders).toEqual([]);
    // 反向自检：唯一出口自己必须命中，否则判据失效时本用例仍全绿（形同虚设）
    expect(seqrefHit).toBe(true);
  });

  it('src 全量扫描：span 范围必须带节点/事件计数（I2）', () => {
    const offenders: string[] = [];
    let seqrefHit = false;
    for (const file of sourceFiles(SRC_ROOT)) {
      const rel = relOf(file);
      if (SPAN_EXEMPT.has(rel)) continue;
      const where = scanSpan(readFileSync(file, 'utf8')).where;
      if (where === null) continue;
      if (rel === SINGLE_EXIT) seqrefHit = true;
      else offenders.push(`${rel} :: ${where}`);
    }
    expect(offenders).toEqual([]);
    expect(seqrefHit).toBe(true);
  });

  it('格式化点必须经单一出口（import 面断言，按真实 import 语句判定）', () => {
    const imports = (rel: string): string[] => importedModules(readFileSync(join(CWD, rel), 'utf8'));
    expect(imports('src/core/identity.ts')).toContain('./seqref.js');
    expect(imports('src/core/render.ts')).toContain('./seqref.js');
    // gates.ts 不自己拼 seq 文案：经 identity 取身份串，或直接调 seqref，两者皆可
    // （2026-12-13 更正：设计册原写「三者都必须 import seqref」，实为手段而非目的）
    const gates = imports('src/core/gates.ts');
    expect(gates.includes('./identity.js') || gates.includes('./seqref.js')).toBe(true);
  });

  it('import 面断言不可被注释满足（负控）', () => {
    const commented = "// 出口在 src/core/seqref.js 那边\nconst x = 1;\n";
    expect(importedModules(commented)).toEqual([]);
    expect(importedModules("import { a } from './seqref.js';")).toEqual(['./seqref.js']);
  });

  it('负控（必命中）：改前的两份跨度模板与真实拒收文案', () => {
    // 改前 identity.ts:14 / render.ts:221 的原样写法
    expect(hits('const s = `seq ${seqs[0]}..${seqs[seqs.length - 1]}`;')).toBe(true);
    expect(hits('const r = `b5..b7(seq ${firstSeq}..${lastSeq}, 2897 tokens)`;')).toBe(true);
    // 真实拒收文案（ACCEPTANCE L56 记录形态）
    expect(hits('`expectSeq 90 is not inside b15(seq ${a}..${b}, assistant)`;')).toBe(true);
  });

  it('负控（必不命中）：事件 seq 跨度、范围在前 seq 在后、纯单值、注释里的旧文案', () => {
    expect(hits('`event seq ${n}: span ${a}..${b} nodes=7 not on surface`;')).toBe(false);
    expect(hits('`(b1..b3) starts at seq ${n}`;')).toBe(false);
    expect(hits('`lock ${id} (seq ${n})`;')).toBe(false);
    expect(hits('`span ${a}..${b} nodes=7`;')).toBe(false);
    // 注释里的旧文案不构成违规（gates.ts 改前文案注记即靠这条）
    expect(hits('// 旧文案：is not inside b15(seq 89..91, assistant)\nconst x = 1;')).toBe(false);
    expect(hits('/* 旧写法 `seq ${a}..${b}` */\nconst y = 2;')).toBe(false);
  });

  it('I2 负控：span 不带计数必命中，带了两种计数都不命中', () => {
    // 改前 identity.ts:30 的多块模板（只有 tokens/blocks，没有 nodes=）
    expect(bareSpan('`${first.id}..${last.id}(span ${a}..${b}, ${t} tokens, ${n} blocks)`;')).toBe(true);
    expect(bareSpan('`b5..b7(span 18..40, 11711 tokens, 5 blocks)`;')).toBe(true);
    expect(bareSpan('`... span ${a}..${b} nodes=${n}`;')).toBe(false);
    expect(bareSpan('`strata:${id} span ${a}..${b} seqs=${n} · released ${t} [plugin]`;')).toBe(false);
    // 该规则只认字面量内的 span 尾随计数；无 span 的模板不受影响
    expect(bareSpan('`compressed b5..b7(seq 22..40, 5598 tokens, 3 blocks)`;')).toBe(false);
  });

  it('判据本身逐条钉死（改判据前必须先改这里）', () => {
    expect(violates('seq ${a}..${b}')).toBe(true);
    expect(violates('seq ${a}')).toBe(false);
    expect(violates('event seq ${a}..${b}')).toBe(false);
    expect(violates('seq ${a}, then ${b}..${c}')).toBe(true);
    expect(bareSpan('span ${a}..${b}')).toBe(true);
    expect(bareSpan('span ${a}..${b} nodes=1')).toBe(false);
    expect(bareSpan('no span here')).toBe(false);
  });
});

/**
 * 事实贡献与全库总量算术的纯函数。Node Worker 与 TypeScript 主线程共用此文件；
 * 不读数据库，不靠 COALESCE 将无数据变成 0。超出安全整数的累计明确抛错。
 */

const MAX = Number.MAX_SAFE_INTEGER;

function nonNegative(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative safe integer`);
  }
  return value;
}

function signed(value, label) {
  if (!Number.isSafeInteger(value)) throw new RangeError(`${label} must be a safe integer`);
  return value;
}

function addSigned(a, b, label) {
  return signed(signed(a, label) + signed(b, label), label);
}

function addCount(a, b, label) {
  return nonNegative(nonNegative(a, label) + nonNegative(b, label), label);
}

function nullableSum(a, b, label) {
  if (a === null) return b === null ? null : signed(b, label);
  if (b === null) return signed(a, label);
  return addSigned(a, b, label);
}

/** 由事实列表计算单个会话贡献。可计算要求 gross 与 summary 同时存在。 */
export function contributionOfFacts(facts) {
  let computableCount = 0;
  let incompleteCount = 0;
  let grossSum = null;
  let summarySum = null;
  let netSum = null;
  let lastCompletedAt = null;
  const versions = new Set();
  for (const fact of facts) {
    const gross = fact.grossTokens;
    const summary = fact.summaryTokens;
    if (gross !== null) nonNegative(gross, 'grossTokens');
    if (summary !== null) nonNegative(summary, 'summaryTokens');
    const completedAt = nonNegative(fact.completedAt, 'completedAt');
    const version = nonNegative(fact.meterVersion, 'meterVersion');
    if (version === 0) throw new RangeError('meterVersion must be positive');
    versions.add(version);
    lastCompletedAt = lastCompletedAt === null ? completedAt : Math.max(lastCompletedAt, completedAt);
    if (gross === null || summary === null) {
      incompleteCount = addCount(incompleteCount, 1, 'incompleteCount');
    } else {
      const net = addSigned(gross, -summary, 'netTokens');
      computableCount = addCount(computableCount, 1, 'computableCount');
      grossSum = nullableSum(grossSum, gross, 'grossSum');
      summarySum = nullableSum(summarySum, summary, 'summarySum');
      netSum = nullableSum(netSum, net, 'netSum');
    }
  }
  return {
    compressCount: addCount(computableCount, incompleteCount, 'compressCount'),
    computableCount,
    incompleteCount,
    grossSum,
    summarySum,
    netSum,
    lastCompletedAt,
    meterVersions: [...versions].sort((a, b) => a - b),
  };
}

export function addTotals(a, b) {
  const bothComputable = addCount(a.computableCount, b.computableCount, 'computableCount');
  const incomplete = addCount(a.incompleteCount, b.incompleteCount, 'incompleteCount');
  const latest = a.lastCompletedAt === null ? b.lastCompletedAt : b.lastCompletedAt === null
    ? a.lastCompletedAt : Math.max(nonNegative(a.lastCompletedAt, 'lastCompletedAt'), nonNegative(b.lastCompletedAt, 'lastCompletedAt'));
  return {
    compressCount: addCount(a.compressCount, b.compressCount, 'compressCount'),
    computableCount: bothComputable,
    incompleteCount: incomplete,
    grossSum: bothComputable === 0 ? null : nullableSum(a.grossSum, b.grossSum, 'grossSum'),
    summarySum: bothComputable === 0 ? null : nullableSum(a.summarySum, b.summarySum, 'summarySum'),
    netSum: bothComputable === 0 ? null : nullableSum(a.netSum, b.netSum, 'netSum'),
    lastCompletedAt: latest,
  };
}

/**
 * 以旧总量减新总量得到删除差值（或 a-b）。最近完成时间无法由两个总量还原：
 * 返回 null 表示调用方必须从更新后的会话行重算全库最大完成时间，不能沿用旧值。
 */
export function subtractTotals(a, b) {
  const computable = nonNegative(nonNegative(a.computableCount, 'computableCount') - nonNegative(b.computableCount, 'computableCount'), 'computableCount');
  const incomplete = nonNegative(nonNegative(a.incompleteCount, 'incompleteCount') - nonNegative(b.incompleteCount, 'incompleteCount'), 'incompleteCount');
  const compressCount = nonNegative(nonNegative(a.compressCount, 'compressCount') - nonNegative(b.compressCount, 'compressCount'), 'compressCount');
  if (computable === 0) {
    return { compressCount, computableCount: 0, incompleteCount: incomplete, grossSum: null, summarySum: null, netSum: null, lastCompletedAt: null };
  }
  if (a.grossSum === null || a.summarySum === null || a.netSum === null || b.grossSum === null || b.summarySum === null || b.netSum === null) {
    throw new RangeError('computable totals must carry sums');
  }
  return {
    compressCount, computableCount: computable, incompleteCount: incomplete,
    grossSum: addSigned(a.grossSum, -b.grossSum, 'grossSum'),
    summarySum: addSigned(a.summarySum, -b.summarySum, 'summarySum'),
    netSum: addSigned(a.netSum, -b.netSum, 'netSum'),
    lastCompletedAt: null,
  };
}

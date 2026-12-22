// 全局压缩统计页签 · 格式化层（纯展示函数：无 React、无状态、无路由常量）。
// 由 client.js 入口的 deps 预声明，与 controller/view chunk 同包分发。
window.__ModuleLoader__.load({
  id: 'dsh-context-strata',
  chunk: 'client.format.js',
  factory() {
    // ---------------------------------------------------------------- 纯展示函数

    /** NULL（无可计算值）与真零严格分开；非法负数也不伪造成数字。 */
    function fmtTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '无可计算值';
      if (value === 0) return '0';
      const abs = Math.abs(value);
      if (abs >= 1_000_000_000) return compactUnit(value / 1_000_000_000) + 'b';
      if (abs >= 1_000_000) return compactUnit(value / 1_000_000) + 'm';
      if (abs >= 1_000) return compactUnit(value / 1_000) + 'k';
      return String(value);
    }

    // 沿用旧页签的紧凑单位：k/m/b 保留一位小数，整数不带小数尾巴。
    function compactUnit(value) {
      const rounded = Math.round(value * 10) / 10;
      return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
    }

    /** 统计契约的时间是毫秒时间戳；兼容旧桩的 ISO 文本，统一按 UTC 显示。 */
    function timeMilliseconds(value) {
      if (typeof value === 'number') {
        const maxDateMs = 8_640_000_000_000_000;
        return Number.isInteger(value) && value >= 0 && value <= maxDateMs ? value : NaN;
      }
      if (typeof value === 'string' && value.length > 0) return Date.parse(value);
      return NaN;
    }

    function fmtTime(value, emptyText) {
      if (value === null || value === undefined || value === '') return emptyText || '暂无';
      const ms = timeMilliseconds(value);
      if (!Number.isFinite(ms)) return '时间格式异常';
      const date = new Date(ms);
      if (Number.isNaN(date.getTime())) return '时间格式异常';
      const iso = date.toISOString();
      return iso.slice(0, 10) + ' ' + iso.slice(11, 19) + ' UTC';
    }

    function fmtCount(value) {
      return typeof value === 'number' && Number.isFinite(value) ? String(value) : '—';
    }

    /** 覆盖口径：ready 显示已覆盖/已知，initializing 只显示已发现进度。 */
    function formatCoverage(rollup, progress, availability) {
      const source = rollup || progress;
      if (!source) return '';
      const covered = source.coveredCount || 0;
      const pending = source.pendingCount || 0;
      const failed = source.failedCount || 0;
      const unavailable = source.unavailableCount || 0;
      const known = covered + pending + failed;
      if (availability === 'ready' && rollup) {
        return '合计为库中已提交的估算；已覆盖 ' + covered + ' / ' + known
          + ' 个可核对会话，另有 ' + pending + ' 个待核对、' + failed
          + ' 个读取失败；' + unavailable + ' 个留存历史的源日志当前不可用。';
      }
      if (known === 0) return '尚未发现可核对的会话，正在读取会话。';
      return '正在读取会话；已发现 ' + known + ' 个可核对会话，已完成 ' + covered
        + ' 个，另有 ' + pending + ' 个待核对、' + failed + ' 个读取失败；'
        + unavailable + ' 个留存历史的源日志当前不可用。';
    }

    function meterVersionNote(versions) {
      const list = Array.isArray(versions)
        ? versions.filter((v) => typeof v === 'number' && Number.isFinite(v))
        : [];
      if (list.length === 0) return '计量版本：暂无已提交事实';
      if (list.length === 1) return '计量版本：v' + list[0];
      return '计量版本：' + list.map((v) => 'v' + v).join('、') + '（混合口径，数值不可直接混比）';
    }

    const SORT_LABEL = { net: '净节省', count: '压缩次数', recent: '最近完成' };

    /** 趋势按完成日聚合；空净额与真零分开，只有至少一条可计算事实才产生数值。 */
    function groupFactsByDay(rows) {
      const map = new Map();
      for (const row of Array.isArray(rows) ? rows : []) {
        const ms = timeMilliseconds(row.completedAt);
        const day = Number.isFinite(ms)
          ? new Date(ms).toISOString().slice(0, 10)
          : '未知日期';
        let slot = map.get(day);
        if (!slot) {
          slot = { day, count: 0, netSum: null, grossSum: null, summarySum: null, meterVersions: [] };
          map.set(day, slot);
        }
        slot.count += 1;
        if (typeof row.meterVersion === 'number' && Number.isFinite(row.meterVersion)
          && !slot.meterVersions.includes(row.meterVersion)) {
          slot.meterVersions.push(row.meterVersion);
        }
        if (typeof row.netTokens === 'number' && Number.isFinite(row.netTokens)) {
          slot.netSum = (slot.netSum === null ? 0 : slot.netSum) + row.netTokens;
        }
        if (typeof row.grossTokens === 'number' && Number.isFinite(row.grossTokens)) {
          slot.grossSum = (slot.grossSum === null ? 0 : slot.grossSum) + row.grossTokens;
        }
        if (typeof row.summaryTokens === 'number' && Number.isFinite(row.summaryTokens)) {
          slot.summarySum = (slot.summarySum === null ? 0 : slot.summarySum) + row.summaryTokens;
        }
      }
      return [...map.values()].sort((a, b) => a.day.localeCompare(b.day));
    }
    return {
      fmtTokens, compactUnit, timeMilliseconds, fmtTime, fmtCount,
      formatCoverage, meterVersionNote, SORT_LABEL, groupFactsByDay,
    };
  },
});

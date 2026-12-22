// 全局压缩统计页签（纯 JS、零构建）。唯一数据源是插件自有的统计路由
// POST /api/context-strata/stats；不再读取会话投影，也不再等待逐笔补齐。
// 页签只展示库中已提交的统计事实：服务端负责排序、求和与分页，这里只做
// 格式化、游标管理与四态展示（已有结果、首次建立、刷新中、不可用）。
window.__ModuleLoader__.load({
  id: 'dsh-context-strata',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const STATS_ROUTE_PATH = '/api/context-strata/stats';
    const SETTINGS_ROUTE_PATH = '/api/context-strata/settings';
    const CONTRACT_VERSION = 1;
    const PAGE_LIMIT = 50;
    const FACTS_PAGE_SIZE = 10;

    function statsError(message, code, retryable) {
      const err = new Error(message);
      err.name = 'StatsReadError';
      if (code !== undefined) err.code = code;
      if (typeof retryable === 'boolean') err.retryable = retryable;
      return err;
    }

    function isAbort(err) {
      return !!err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    }

    function errorInfo(err) {
      return {
        message: err && typeof err.message === 'string' && err.message
          ? err.message
          : '统计读取失败，请重试',
        code: err && typeof err.code === 'string' ? err.code : undefined,
        retryable: err && typeof err.retryable === 'boolean' ? err.retryable : true,
      };
    }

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

    // ---------------------------------------------------------------- 同源传输

    function resolveFetch(scope) {
      const transport = scope.__DSH_TRANSPORT__;
      if (transport && typeof transport.fetch === 'function') return transport.fetch.bind(transport);
      if (typeof scope.fetch === 'function') return scope.fetch.bind(scope);
      return null;
    }

    function resolveUrl(scope, path) {
      const doc = scope.document || (typeof document !== 'undefined' ? document : undefined);
      const base = doc && typeof doc.baseURI === 'string' && doc.baseURI ? doc.baseURI : 'http://localhost/';
      return new URL(path, base).toString();
    }

    /**
     * 传输只做 HTTP 与契约形状校验。所有业务错误统一成 StatsReadError，
     * 保留 code/retryable，让控制器能区分游标失效与普通失败。
     */
    function createStatsTransport(env) {
      const scope = env || (typeof globalThis !== 'undefined' ? globalThis : {});

      // 双键设置写面：patch 只带待写键（compressionEnabled / growthTokens
      // 至少其一），请求体恒带契约版本；响应双键回显时收下 growthTokens，
      // 开关路径对缺失该键的旧宿主零注入响应保持宽容。
      async function writeSettings(patch, options) {
        const fetcher = resolveFetch(scope);
        if (!fetcher) throw statsError('统计读取通道不可用', 'transport-unavailable');
        let url;
        try { url = resolveUrl(scope, SETTINGS_ROUTE_PATH); }
        catch { throw statsError('统计路由地址无法解析', 'bad-url'); }
        const signal = options && options.signal;
        let response;
        try {
          response = await fetcher(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(Object.assign({ contractVersion: CONTRACT_VERSION }, patch)),
            signal,
          });
        } catch (err) {
          if (isAbort(err)) throw err;
          throw statsError('设置服务暂时无法连接', 'network', true);
        }
        if (!response || typeof response.json !== 'function') {
          throw statsError('设置响应格式异常', 'bad-response');
        }
        let payload;
        try { payload = await response.json(); }
        catch {
          if (!response.ok) throw statsError('设置失败（HTTP ' + response.status + '）', 'http-' + response.status, true);
          throw statsError('设置响应格式异常', 'bad-response');
        }
        if (!response.ok || (payload && payload.status === 'error')) {
          const detail = payload && payload.error;
          throw statsError(
            detail && typeof detail.message === 'string' && detail.message.length > 0
              ? detail.message
              : '设置失败（HTTP ' + response.status + '）',
            detail && detail.code,
            detail && typeof detail.retryable === 'boolean' ? detail.retryable : true,
          );
        }
        if (!payload || payload.contractVersion !== CONTRACT_VERSION || payload.status !== 'ok'
          || typeof payload.compressionEnabled !== 'boolean' || typeof payload.changed !== 'boolean') {
          throw statsError('设置响应格式异常', 'bad-response');
        }
        const growthValid = typeof payload.growthTokens === 'number'
          && Number.isFinite(payload.growthTokens) && payload.growthTokens > 0;
        if (patch && patch.growthTokens !== undefined && !growthValid) {
          throw statsError('设置响应格式异常', 'bad-response');
        }
        const result = { compressionEnabled: payload.compressionEnabled, changed: payload.changed };
        if (growthValid) result.growthTokens = payload.growthTokens;
        return result;
      }

      return {
        async read(request, options) {
          const fetcher = resolveFetch(scope);
          if (!fetcher) throw statsError('统计读取通道不可用', 'transport-unavailable');
          let url;
          try { url = resolveUrl(scope, STATS_ROUTE_PATH); }
          catch { throw statsError('统计路由地址无法解析', 'bad-url'); }
          const signal = options && options.signal;
          let response;
          try {
            response = await fetcher(url, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(Object.assign({ contractVersion: CONTRACT_VERSION }, request)),
              signal,
            });
          } catch (err) {
            if (isAbort(err)) throw err;
            throw statsError('统计服务暂时无法连接', 'network', true);
          }
          if (!response || typeof response.json !== 'function') {
            throw statsError('统计响应格式异常', 'bad-response');
          }
          let payload;
          try { payload = await response.json(); }
          catch {
            if (!response.ok) throw statsError('统计读取失败（HTTP ' + response.status + '）', 'http-' + response.status, true);
            throw statsError('统计响应格式异常', 'bad-response');
          }
          if (!response.ok || (payload && payload.status === 'error')) {
            const detail = payload && payload.error;
            throw statsError(
              detail && typeof detail.message === 'string' && detail.message.length > 0
                ? detail.message
                : '统计读取失败（HTTP ' + response.status + '）',
              detail && detail.code,
              detail && typeof detail.retryable === 'boolean' ? detail.retryable : true,
            );
          }
          if (!payload || payload.contractVersion !== CONTRACT_VERSION || payload.status !== 'ok'
            || payload.kind !== request.kind) {
            throw statsError('统计响应格式异常', 'bad-response');
          }
          if (request.kind === 'summary') {
            const summary = payload.summary;
            if (!summary || typeof summary !== 'object'
              || !['available', 'missing', 'unavailable'].includes(summary.state)) {
              throw statsError('摘要响应格式异常', 'bad-response');
            }
            if (summary.state === 'available') {
              if (typeof summary.text !== 'string' || summary.text.length === 0) {
                throw statsError('摘要响应缺少正文', 'bad-response');
              }
              if (summary.message !== null || summary.retryable !== false) {
                throw statsError('摘要响应状态矛盾', 'bad-response');
              }
            } else if (summary.text !== null
              || typeof summary.message !== 'string' || summary.message.length === 0
              || typeof summary.retryable !== 'boolean') {
              throw statsError('摘要响应缺少原因或字段类型异常', 'bad-response');
            }
            return payload;
          }
          if (typeof payload.availability !== 'string') {
            throw statsError('统计响应格式异常', 'bad-response');
          }
          if (!['ready', 'initializing', 'unavailable'].includes(payload.availability)) {
            throw statsError('统计响应状态未知', 'bad-response');
          }
          if (payload.availability === 'ready' && (typeof payload.dataVersion !== 'string' || !payload.dataVersion)) {
            throw statsError('统计响应缺少数据版本', 'bad-response');
          }
          return payload;
        },
        writeSettings,
        async writeCompression(enabled, options) {
          const result = await writeSettings({ compressionEnabled: enabled === true }, options);
          return { compressionEnabled: result.compressionEnabled, changed: result.changed };
        },
      };
    }

    // ---------------------------------------------------------------- 状态控制器

    function initialStatsState() {
      return {
        loading: true,
        checking: false,
        availability: 'loading',
        page: null,
        dataVersion: null,
        observedAt: null,
        progress: null,
        unavailable: null,
        refreshError: null,
        sort: 'recent',
        sessions: [],
        nextSessionsCursor: null,
        sessionsLoading: false,
        sessionsError: null,
        selectedSessionId: null,
        trend: { rows: [], nextCursor: null, loading: false, error: null },
        facts: { rows: [], nextCursor: null, loading: false, error: null },
        factsPage: 1,
        summaries: {},
        compressionEnabled: undefined,
        compressionPending: false,
        compressionError: null,
        growthTokens: undefined,
        growthPending: false,
        growthError: null,
        hero: null,
        heroError: null,
        heroLoaded: false,
      };
    }

    /**
     * 页签读取控制器（与 React 解耦）：
     * - page 读取单飞：在途重复触发不排队，请求代号丢弃过期结果；
     * - 旧快照在刷新失败/库不可用时保留，错误单独展示，不清数字；
     * - 只在进入页签时读取一次；不轮询、不连接事件流、不随可见性自动重读；
     * - 用户手动刷新才重新读取，失败时保留已有数字并展示原因；
     * - 会话榜与事实页各有 AbortController 与请求代号，切排序/会话取消旧请求；
     * - 游标失效（409 cursor-invalid）重置到第一页重新取，不把两页拼接。
     */
    function createStatsController(transport, onState, options) {
      const opt = options || {};
      const listLimit = typeof opt.listLimit === 'number' ? opt.listLimit : 20;
      const factsLimit = typeof opt.factsLimit === 'number' ? opt.factsLimit : PAGE_LIMIT;
      const fixedSessionId = typeof opt.fixedSessionId === 'string' && opt.fixedSessionId.length > 0
        ? opt.fixedSessionId
        : null;

      let state = initialStatsState();
      let active = false;
      let pageInflight = false;
      let pageCtrl = null;
      let pageSeq = 0;
      let listCtrl = null;
      let listSeq = 0;
      let trendCtrl = null;
      let trendSeq = 0;
      let factsCtrl = null;
      let factsSeq = 0;
      let trendInitialized = false;
      let factsInitialized = false;
      let summarySeq = 0;
      let compressionCtrl = null;
      let compressionSeq = 0;
      let heroCtrl = null;
      let heroSeq = 0;
      let growthCtrl = null;
      let growthSeq = 0;
      let settingsEpoch = 0;
      const summaryControllers = new Map();
      const summaryTokens = new Map();
      const summaryCache = new Map();

      function emit(patch) {
        state = Object.assign({}, state, patch);
        try { onState(state); } catch { /* 展示层异常不影响控制器继续收尾 */ }
      }

      function abort(controller) {
        if (controller) {
          try { controller.abort(); } catch { /* 已结束 */ }
        }
      }

      function failWithoutSnapshot(err) {
        const info = errorInfo(err);
        emit({
          checking: false,
          loading: false,
          availability: state.page ? state.availability : 'unavailable',
          unavailable: state.page ? state.unavailable : info,
          refreshError: info,
          observedAt: state.observedAt,
        });
      }

      // 双键设置值由每次 stats 响应落定（page/会话列表/趋势/事实/hero 同规）；切换进行中到达的读取丢弃对应字段，
      // 且派发时捕获的 settingsEpoch 若已落后于现行（派发后已有设置成功落地），整单响应不参与双键更新，
      // 防止在途旧读把刚写入的新值盖回。
      function settingsPatchFrom(payload, epochAtDispatch) {
        if (epochAtDispatch !== settingsEpoch) return {};
        const patch = {};
        if (!state.compressionPending && payload && typeof payload.compressionEnabled === 'boolean') {
          patch.compressionEnabled = payload.compressionEnabled;
        }
        if (!state.growthPending && payload && typeof payload.growthTokens === 'number'
          && Number.isFinite(payload.growthTokens) && payload.growthTokens > 0) {
          patch.growthTokens = payload.growthTokens;
        }
        return patch;
      }

      async function refreshPage() {
        if (!active || pageInflight) return;
        pageInflight = true;
        const seq = ++pageSeq;
        const ctrl = new AbortController();
        pageCtrl = ctrl;
        const epochAtDispatch = settingsEpoch;
        const startPatch = { checking: true, loading: state.page ? state.loading : true };
        if (!state.page) startPatch.availability = 'loading';
        emit(startPatch);
        let payload;
        try {
          payload = await transport.read({ kind: 'page', limit: listLimit }, { signal: ctrl.signal });
        } catch (err) {
          if (!active || seq !== pageSeq || isAbort(err)) return;
          pageCtrl = null;
          pageInflight = false;
          failWithoutSnapshot(err);
          return;
        }
        if (!active || seq !== pageSeq) return;
        pageCtrl = null;
        pageInflight = false;
        const settingsPatch = settingsPatchFrom(payload, epochAtDispatch);

        if (payload.availability === 'ready') {
          const previousVersion = state.dataVersion;
          const firstSnapshot = state.page === null;
          const versionChanged = !firstSnapshot && previousVersion !== payload.dataVersion;
          const replaceLists = firstSnapshot || versionChanged;
          const patch = {
            loading: false,
            checking: false,
            availability: 'ready',
            page: payload,
            dataVersion: payload.dataVersion,
            observedAt: payload.observedAt || null,
            progress: payload.progress || null,
            unavailable: null,
            refreshError: null,
            ...settingsPatch,
          };
          // 同版本的手动刷新只更新概览；已加载的多页会话/游标不能被第一页覆盖。
          if (replaceLists) {
            if (state.sort === 'recent') {
              // 默认（最近完成）排序的第一页已随 page 返回；同时作废在途的旧页，避免跳页拼接。
              listSeq += 1;
              abort(listCtrl);
              listCtrl = null;
              patch.sessions = Array.isArray(payload.sessions) ? payload.sessions : [];
              patch.nextSessionsCursor = payload.nextSessionsCursor || null;
              patch.sessionsLoading = false;
              patch.sessionsError = null;
            } else {
              // 其它排序必须按当前排序重取，不能展示上一版本的榜或旧游标。
              patch.sessions = [];
              patch.nextSessionsCursor = null;
              patch.sessionsLoading = false;
              patch.sessionsError = null;
            }
          }
          emit(patch);
          if (versionChanged || (firstSnapshot && state.sort !== 'recent')) loadSessions({ reset: true });
          if (!trendInitialized || versionChanged) loadTrend({ reset: true });
          if (state.selectedSessionId && (!factsInitialized || versionChanged)) loadFacts({ reset: true });
        } else if (payload.availability === 'initializing') {
          emit({
            loading: false,
            checking: false,
            availability: 'initializing',
            dataVersion: state.page ? state.dataVersion : null,
            observedAt: payload.observedAt || null,
            progress: payload.progress || null,
            unavailable: null,
            refreshError: null,
            ...settingsPatch,
          });
        } else {
          const unavailable = payload.unavailable && typeof payload.unavailable === 'object'
            ? payload.unavailable
            : { code: 'unavailable', message: '统计库暂时不可用', retryable: true };
          emit({
            loading: false,
            checking: false,
            availability: 'unavailable',
            observedAt: payload.observedAt || state.observedAt,
            unavailable,
            refreshError: null,
            ...settingsPatch,
          });
        }
      }

      async function loadSessions(opts) {
        const reset = !opts || opts.reset !== false;
        const cursor = reset ? null : state.nextSessionsCursor;
        if (!reset && (!cursor || state.sessionsLoading)) return;
        abort(listCtrl);
        const seq = ++listSeq;
        const ctrl = new AbortController();
        listCtrl = ctrl;
        const sortAtCall = state.sort;
        const epochAtDispatch = settingsEpoch;
        emit({ sessionsLoading: true, sessionsError: null });
        let payload;
        try {
          const request = { kind: 'sessions', sort: sortAtCall, limit: listLimit };
          if (cursor) request.cursor = cursor;
          payload = await transport.read(request, { signal: ctrl.signal });
        } catch (err) {
          if (!active || seq !== listSeq || isAbort(err)) return;
          listCtrl = null;
          if ((err && err.code === 'cursor-invalid') && cursor) {
            emit({ sessions: [], nextSessionsCursor: null, sessionsLoading: false, sessionsError: null });
            loadSessions({ reset: true });
            return;
          }
          emit({ sessionsLoading: false, sessionsError: errorInfo(err).message });
          return;
        }
        if (!active || seq !== listSeq || sortAtCall !== state.sort) return;
        listCtrl = null;
        if (payload.availability !== 'ready') {
          const message = payload.unavailable && typeof payload.unavailable.message === 'string'
            ? payload.unavailable.message
            : '统计库正在重新建立索引，稍后重试';
          emit({ sessionsLoading: false, sessionsError: message });
          return;
        }
        const rows = Array.isArray(payload.sessions) ? payload.sessions : [];
        let nextRows;
        if (reset) nextRows = rows;
        else {
          const seen = new Set(state.sessions.map((row) => row.sessionId));
          nextRows = state.sessions.concat(rows.filter((row) => !seen.has(row.sessionId)));
        }
        emit({
          sessions: nextRows,
          nextSessionsCursor: payload.nextCursor || null,
          sessionsLoading: false,
          sessionsError: null,
          ...settingsPatchFrom(payload, epochAtDispatch),
        });
      }

      async function loadTrend(opts) {
        const reset = !opts || opts.reset !== false;
        const cursor = reset ? null : state.trend.nextCursor;
        if (!reset && (!cursor || state.trend.loading)) return;
        abort(trendCtrl);
        const seq = ++trendSeq;
        const ctrl = new AbortController();
        trendCtrl = ctrl;
        trendInitialized = true;
        const epochAtDispatch = settingsEpoch;
        emit({ trend: Object.assign({}, state.trend, { loading: true, error: null }) });
        let payload;
        try {
          const request = { kind: 'facts', limit: factsLimit };
          if (cursor) request.cursor = cursor;
          payload = await transport.read(request, { signal: ctrl.signal });
        } catch (err) {
          if (!active || seq !== trendSeq || isAbort(err)) return;
          trendCtrl = null;
          if ((err && err.code === 'cursor-invalid') && cursor) {
            emit({ trend: { rows: [], nextCursor: null, loading: false, error: null } });
            loadTrend({ reset: true });
            return;
          }
          emit({ trend: Object.assign({}, state.trend, { loading: false, error: errorInfo(err).message }) });
          return;
        }
        if (!active || seq !== trendSeq) return;
        trendCtrl = null;
        if (payload.availability !== 'ready') {
          const message = payload.unavailable && typeof payload.unavailable.message === 'string'
            ? payload.unavailable.message
            : '统计库正在重新建立索引，稍后重试';
          emit({ trend: Object.assign({}, state.trend, { loading: false, error: message }) });
          return;
        }
        const rows = Array.isArray(payload.facts) ? payload.facts : [];
        let nextRows;
        if (reset) nextRows = rows;
        else {
          const seen = new Set(state.trend.rows.map((row) => row.compactionId));
          nextRows = state.trend.rows.concat(rows.filter((row) => !seen.has(row.compactionId)));
        }
        emit({ trend: { rows: nextRows, nextCursor: payload.nextCursor || null, loading: false, error: null }, ...settingsPatchFrom(payload, epochAtDispatch) });
      }

      async function loadFacts(opts) {
        const reset = !opts || opts.reset !== false;
        const cursor = reset ? null : state.facts.nextCursor;
        if (!state.selectedSessionId) return;
        if (!reset && (!cursor || state.facts.loading)) return;
        abort(factsCtrl);
        const seq = ++factsSeq;
        const ctrl = new AbortController();
        factsCtrl = ctrl;
        factsInitialized = true;
        const sessionAtCall = state.selectedSessionId;
        const epochAtDispatch = settingsEpoch;
        emit({ facts: Object.assign({}, state.facts, { loading: true, error: null }) });
        let payload;
        try {
          const request = { kind: 'facts', sessionId: sessionAtCall, limit: factsLimit };
          if (cursor) request.cursor = cursor;
          payload = await transport.read(request, { signal: ctrl.signal });
        } catch (err) {
          if (!active || seq !== factsSeq || sessionAtCall !== state.selectedSessionId || isAbort(err)) return;
          factsCtrl = null;
          if ((err && err.code === 'cursor-invalid') && cursor) {
            emit({ facts: { rows: [], nextCursor: null, loading: false, error: null }, factsPage: 1 });
            loadFacts({ reset: true });
            return;
          }
          emit({ facts: Object.assign({}, state.facts, { loading: false, error: errorInfo(err).message }) });
          return;
        }
        if (!active || seq !== factsSeq || sessionAtCall !== state.selectedSessionId) return;
        factsCtrl = null;
        if (payload.availability !== 'ready') {
          const message = payload.unavailable && typeof payload.unavailable.message === 'string'
            ? payload.unavailable.message
            : '统计库正在重新建立索引，稍后重试';
          emit({ facts: Object.assign({}, state.facts, { loading: false, error: message }) });
          return;
        }
        const rows = Array.isArray(payload.facts) ? payload.facts : [];
        let nextRows;
        if (reset) nextRows = rows;
        else {
          const seen = new Set(state.facts.rows.map((row) => row.compactionId));
          nextRows = state.facts.rows.concat(rows.filter((row) => !seen.has(row.compactionId)));
        }
        emit({ facts: { rows: nextRows, nextCursor: payload.nextCursor || null, loading: false, error: null }, factsPage: reset ? 1 : state.factsPage, ...settingsPatchFrom(payload, epochAtDispatch) });
      }

      // 会话模式本会话概况：单行读取落 hero 槽；失败记 heroError 不崩，facts 独立加载。
      async function loadHero() {
        if (!fixedSessionId) return;
        abort(heroCtrl);
        const seq = ++heroSeq;
        const ctrl = new AbortController();
        heroCtrl = ctrl;
        const epochAtDispatch = settingsEpoch;
        emit({ heroError: null, heroLoaded: false });
        let payload;
        try {
          payload = await transport.read(
            { kind: 'sessions', sessionId: fixedSessionId, limit: 1, sort: 'net' },
            { signal: ctrl.signal },
          );
        } catch (err) {
          if (!active || seq !== heroSeq || isAbort(err)) return;
          heroCtrl = null;
          emit({ hero: null, heroError: errorInfo(err).message || '本会话统计读取失败' });
          return;
        }
        if (!active || seq !== heroSeq) return;
        heroCtrl = null;
        if (payload.availability !== 'ready') {
          const message = payload.unavailable && typeof payload.unavailable.message === 'string'
            ? payload.unavailable.message
            : '统计库正在重新建立索引，稍后重试';
          emit({ hero: null, heroError: message });
          return;
        }
        const rows = Array.isArray(payload.sessions) ? payload.sessions : [];
        emit({ hero: rows[0] || null, heroError: null, heroLoaded: true, ...settingsPatchFrom(payload, epochAtDispatch) });
      }

      function start() {
        if (active) return;
        active = true;
        trendInitialized = false;
        factsInitialized = false;
        summaryCache.clear();
        const base = initialStatsState();
        state = fixedSessionId
          ? Object.assign(base, { selectedSessionId: fixedSessionId, loading: false, checking: false, availability: 'ready' })
          : base;
        if (fixedSessionId) {
          loadHero();
          loadFacts({ reset: true });
          return;
        }
        refreshPage();
      }

      function stop() {
        active = false;
        pageSeq += 1;
        listSeq += 1;
        trendSeq += 1;
        factsSeq += 1;
        summarySeq += 1;
        compressionSeq += 1;
        heroSeq += 1;
        growthSeq += 1;
        pageInflight = false;
        abort(pageCtrl); pageCtrl = null;
        abort(listCtrl); listCtrl = null;
        abort(trendCtrl); trendCtrl = null;
        abort(factsCtrl); factsCtrl = null;
        abort(compressionCtrl); compressionCtrl = null;
        abort(heroCtrl); heroCtrl = null;
        abort(growthCtrl); growthCtrl = null;
        for (const ctrl of summaryControllers.values()) abort(ctrl);
        summaryControllers.clear();
        summaryTokens.clear();
      }

      function retry() {
        if (!active) return;
        if (fixedSessionId) {
          loadHero();
          loadFacts({ reset: true });
          return;
        }
        refreshPage();
        if (state.sessionsError) loadSessions({ reset: true });
        if (state.trend.error) loadTrend({ reset: true });
        if (state.selectedSessionId && state.facts.error) loadFacts({ reset: true });
      }

      function setSort(sort) {
        if (!active || fixedSessionId || !SORT_LABEL[sort] || state.sort === sort) return;
        emit({ sort });
        loadSessions({ reset: true });
      }

      function selectSession(sessionId) {
        if (!active || fixedSessionId || !sessionId || state.selectedSessionId === sessionId) return;
        abort(factsCtrl);
        factsSeq += 1;
        factsInitialized = false;
        emit({
          selectedSessionId: sessionId,
          facts: { rows: [], nextCursor: null, loading: false, error: null },
        });
        loadFacts({ reset: true });
      }

      async function loadSummary(sessionId, compactionId) {
        if (!active) return;
        const key = sessionId + '\u0000' + compactionId;
        const previous = summaryControllers.get(key);
        if (previous) abort(previous);
        const token = ++summarySeq;
        const ctrl = new AbortController();
        summaryControllers.set(key, ctrl);
        summaryTokens.set(key, token);
        emit({
          summaries: Object.assign({}, state.summaries, {
            [key]: { open: true, status: 'loading', text: null, message: null, retryable: false },
          }),
        });
        let payload;
        try {
          payload = await transport.read({ kind: 'summary', sessionId, compactionId }, { signal: ctrl.signal });
        } catch (err) {
          if (!active || summaryTokens.get(key) !== token || isAbort(err)) return;
          summaryControllers.delete(key);
          const info = errorInfo(err);
          emit({
            summaries: Object.assign({}, state.summaries, {
              [key]: {
                open: true, status: 'unavailable', text: null,
                message: info.message || '读取当时摘要失败，请重试', retryable: info.retryable !== false,
              },
            }),
          });
          return;
        }
        if (!active || summaryTokens.get(key) !== token) return;
        summaryControllers.delete(key);
        const summary = payload && payload.summary;
        const stillOpen = state.summaries[key] ? state.summaries[key].open : true;
        if (summary && summary.state === 'available') {
          const entry = { status: 'ready', text: summary.text, message: null, retryable: false };
          summaryCache.set(key, entry);
          emit({
            summaries: Object.assign({}, state.summaries, {
              [key]: Object.assign({ open: stillOpen }, entry),
            }),
          });
        } else {
          const entry = {
            status: 'unavailable', text: null,
            message: (summary && summary.message) || '暂时无法读取当时摘要',
            retryable: !summary || summary.retryable !== false,
          };
          summaryCache.set(key, entry);
          emit({
            summaries: Object.assign({}, state.summaries, {
              [key]: Object.assign({ open: stillOpen }, entry),
            }),
          });
        }
      }

      function toggleSummary(sessionId, compactionId) {
        if (!active || !sessionId || !compactionId) return;
        const key = sessionId + '\u0000' + compactionId;
        const current = state.summaries[key];
        if (current && current.open) {
          emit({ summaries: Object.assign({}, state.summaries, { [key]: Object.assign({}, current, { open: false }) }) });
          return;
        }
        if (current && current.status === 'ready') {
          emit({ summaries: Object.assign({}, state.summaries, { [key]: Object.assign({}, current, { open: true }) }) });
          return;
        }
        const cached = summaryCache.get(key);
        if (cached) {
          emit({ summaries: Object.assign({}, state.summaries, { [key]: Object.assign({}, cached, { open: true }) }) });
          return;
        }
        loadSummary(sessionId, compactionId);
      }

      async function toggleCompression() {
        if (!active || state.compressionPending) return;
        if (typeof state.compressionEnabled !== 'boolean') return;
        if (!transport || typeof transport.writeCompression !== 'function') return;
        const desired = !state.compressionEnabled;
        const seq = ++compressionSeq;
        const ctrl = new AbortController();
        compressionCtrl = ctrl;
        // 不乐观翻转：先进入 pending，结果以服务端实读值为准。
        emit({ compressionPending: true, compressionError: null });
        let result;
        try {
          result = await transport.writeCompression(desired, { signal: ctrl.signal });
        } catch (err) {
          if (isAbort(err)) {
            // 中止：当前唯一源为 stop()（彼时 seq 已推进、start 时整体复位
            // 状态，不可见）；seq 仍现行时主动清 pending 防悬挂。
            if (active && seq === compressionSeq) {
              compressionCtrl = null;
              emit({ compressionPending: false });
            }
            return;
          }
          if (!active || seq !== compressionSeq) return;
          compressionCtrl = null;
          emit({ compressionPending: false, compressionError: errorInfo(err) });
          refreshPage();
          return;
        }
        if (!active || seq !== compressionSeq) return;
        compressionCtrl = null;
        if (result && typeof result.compressionEnabled === 'boolean') {
          settingsEpoch += 1;
          emit({ compressionEnabled: result.compressionEnabled, compressionPending: false, compressionError: null });
        } else {
          emit({ compressionPending: false, compressionError: errorInfo(new Error('设置响应格式异常')) });
          refreshPage();
        }
      }

      async function saveGrowthTokens(tokens) {
        if (!active || state.growthPending) return false;
        if (!transport || typeof transport.writeSettings !== 'function') return false;
        const seq = ++growthSeq;
        const ctrl = new AbortController();
        growthCtrl = ctrl;
        // 不乐观更新：先进入 pending，结果以服务端实读值为准；失败不调 refreshPage（阈值保持原值）。
        emit({ growthPending: true, growthError: null });
        let result;
        try {
          result = await transport.writeSettings({ growthTokens: tokens }, { signal: ctrl.signal });
        } catch (err) {
          if (isAbort(err)) {
            if (active && seq === growthSeq) {
              growthCtrl = null;
              emit({ growthPending: false });
            }
            return false;
          }
          if (!active || seq !== growthSeq) return false;
          growthCtrl = null;
          emit({ growthPending: false, growthError: errorInfo(err) });
          return false;
        }
        if (!active || seq !== growthSeq) return false;
        growthCtrl = null;
        const saved = result && result.growthTokens;
        if (typeof saved === 'number' && Number.isFinite(saved) && saved > 0) {
          settingsEpoch += 1;
          emit({ growthTokens: saved, growthPending: false, growthError: null });
          return true;
        } else {
          emit({ growthPending: false, growthError: errorInfo(new Error('设置响应格式异常')) });
          return false;
        }
      }

      function retrySummary(sessionId, compactionId) {
        if (!active || !sessionId || !compactionId) return;
        summaryCache.delete(sessionId + '\u0000' + compactionId);
        loadSummary(sessionId, compactionId);
      }

      function loadMoreSessions() { loadSessions({ reset: false }); }
      function loadMoreTrend() { loadTrend({ reset: false }); }
      function loadMoreFacts() { loadFacts({ reset: false }); }
      function setFactsPage(page) {
        if (!active) return;
        const next = Math.floor(Number(page));
        if (!Number.isFinite(next) || next < 1 || next === state.factsPage) return;
        emit({ factsPage: next });
      }
      function retrySessions() { loadSessions({ reset: true }); }
      function retryTrend() { loadTrend({ reset: true }); }
      function retryFacts() { loadFacts({ reset: true }); }

      return {
        start,
        stop,
        retry,
        setSort,
        selectSession,
        loadMoreSessions,
        loadMoreTrend,
        loadMoreFacts,
        setFactsPage,
        retrySessions,
        retryTrend,
        retryFacts,
        toggleSummary,
        retrySummary,
        toggleCompression,
        saveGrowthTokens,
        getState() { return state; },
      };
    }

    // ---------------------------------------------------------------- 呈现组件

    const STATS_CSS = `
.strata-stats-root {
  --s-bg: light-dark(#f3f5f8, #0d1016);
  --s-panel: light-dark(#ffffff, #151a22);
  --s-soft: light-dark(#f7f9fb, #1a212b);
  --s-border: light-dark(rgba(23, 38, 59, .10), rgba(220, 232, 245, .09));
  --s-border-strong: light-dark(rgba(23, 38, 59, .16), rgba(220, 232, 245, .16));
  --s-text: light-dark(#172335, #edf2f7);
  --s-muted: light-dark(#68778b, #94a2b4);
  --s-faint: light-dark(#8a98aa, #748195);
  --s-accent: light-dark(#0b8569, #4fd3ae);
  --s-accent-soft: light-dark(rgba(11, 133, 105, .09), rgba(79, 211, 174, .11));
  --s-danger: light-dark(#bb3e36, #ff8278);
  --s-danger-soft: light-dark(rgba(187, 62, 54, .08), rgba(255, 130, 120, .10));
  --s-warn: light-dark(#94621a, #e7b565);
  --s-shadow: light-dark(0 1px 2px rgba(15, 28, 46, .04), 0 1px 2px rgba(0, 0, 0, .22));
  height: 100%;
  overflow-y: auto;
  background:
    radial-gradient(900px 260px at 15% -8%, light-dark(rgba(11, 133, 105, .07), rgba(79, 211, 174, .06)), transparent 70%),
    var(--s-bg);
  color: var(--s-text);
  font: 13px/1.55 "Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif;
  container-type: inline-size;
  scrollbar-gutter: stable;
}
.strata-stats-root *, .strata-stats-root *::before, .strata-stats-root *::after { box-sizing: border-box; }
.strata-stats-root button { font: inherit; color: inherit; }
.strata-stats-root button:focus-visible, .strata-stats-root [role="button"]:focus-visible, .strata-stats-root summary:focus-visible {
  outline: 2px solid var(--s-accent);
  outline-offset: 2px;
}
.strata-stats-shell { max-width: 1240px; margin: 0 auto; padding: 22px 24px 36px; }
.strata-hero {
  position: relative;
  overflow: hidden;
  display: flex;
  justify-content: space-between;
  gap: 18px 28px;
  flex-wrap: wrap;
  padding: 24px 26px 22px;
  border-radius: 22px;
  color: #edfff9;
  background:
    radial-gradient(420px 220px at 88% -30%, rgba(156, 255, 224, .22), transparent 70%),
    linear-gradient(130deg, #0a5b4c 0%, #0a7a62 48%, #0f9878 100%);
  box-shadow: 0 10px 28px rgba(6, 80, 64, .22), inset 0 1px 0 rgba(255, 255, 255, .13);
}
.strata-hero::after {
  content: "";
  position: absolute;
  right: -54px;
  bottom: -86px;
  width: 218px;
  height: 218px;
  border-radius: 50%;
  border: 30px solid rgba(255, 255, 255, .055);
  pointer-events: none;
}
.strata-hero-main { position: relative; z-index: 1; min-width: 0; flex: 1 1 330px; }
.strata-eyebrow { display: flex; align-items: center; gap: 7px; font-size: 11px; font-weight: 650; letter-spacing: .11em; color: rgba(235, 255, 249, .76); }
.strata-eyebrow::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: #8dffd9; box-shadow: 0 0 0 3px rgba(141, 255, 217, .16); }
.strata-hero-number { display: flex; align-items: baseline; gap: 8px; margin-top: 8px; font-size: clamp(36px, 5.4cqi, 56px); line-height: 1.08; font-weight: 700; letter-spacing: -.025em; font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.strata-hero-number small { font-size: 13px; font-weight: 500; letter-spacing: 0; color: rgba(235, 255, 249, .67); }
.strata-hero-caption { margin-top: 3px; color: rgba(235, 255, 249, .76); font-size: 12px; }
.strata-hero-facts { display: flex; flex-wrap: wrap; gap: 10px 26px; margin-top: 19px; padding-top: 15px; border-top: 1px solid rgba(255, 255, 255, .14); }
.strata-hero-fact { min-width: 0; }
.strata-hero-fact span { display: block; font-size: 11px; color: rgba(235, 255, 249, .64); }
.strata-hero-fact strong { display: block; margin-top: 1px; font-size: 14px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; }
.strata-hero-side { position: relative; z-index: 1; display: flex; flex-direction: column; align-items: flex-end; gap: 9px; padding-top: 2px; }
.strata-hero-updated { font-size: 11px; color: rgba(235, 255, 249, .68); text-align: right; }
.strata-hero-actions { display: flex; align-items: center; gap: 9px; }
.strata-live { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; color: rgba(235, 255, 249, .78); }
.strata-live::before { content: ""; width: 6px; height: 6px; border-radius: 50%; background: #7cf5ce; box-shadow: 0 0 0 3px rgba(124, 245, 206, .16); }
.strata-live.is-warn { color: #ffe0a6; }
.strata-live.is-warn::before { background: #ffd078; box-shadow: none; }
.strata-refresh { display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 10px; border: 1px solid rgba(255, 255, 255, .24); background: rgba(255, 255, 255, .12); color: #f3fffb; cursor: pointer; font-size: 12px; font-weight: 600; backdrop-filter: blur(4px); transition: background .15s ease, border-color .15s ease; }
.strata-refresh:hover:not(:disabled) { background: rgba(255, 255, 255, .20); border-color: rgba(255, 255, 255, .36); }
.strata-refresh:disabled { opacity: .65; cursor: default; }
.strata-refresh svg.spin { animation: strata-spin .9s linear infinite; }
@keyframes strata-spin { to { transform: rotate(360deg); } }
.strata-scope { display: flex; align-items: flex-start; gap: 8px; padding: 11px 4px 0; color: var(--s-muted); font-size: 12px; line-height: 1.7; }
.strata-scope-dot { flex: none; width: 6px; height: 6px; border-radius: 50%; background: var(--s-accent); margin-top: 7px; }
.strata-scope-text { min-width: 0; }
.strata-warn-pill { display: inline-block; margin-left: 6px; padding: 1px 7px; border-radius: 999px; background: var(--s-danger-soft); color: var(--s-danger); font-size: 11px; font-weight: 600; }
.strata-alert { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-top: 12px; padding: 10px 13px; border-radius: 12px; border: 1px solid var(--s-border-strong); background: var(--s-soft); font-size: 12px; }
.strata-alert.is-danger, .strata-alert.is-warn { border-color: color-mix(in srgb, var(--s-danger) 28%, transparent); background: var(--s-danger-soft); color: var(--s-danger); }
.strata-alert.is-warn { border-color: color-mix(in srgb, var(--s-warn) 28%, transparent); background: var(--s-danger-soft); color: var(--s-warn); }
.strata-text-btn { display: inline-flex; align-items: center; gap: 5px; padding: 4px 10px; border-radius: 8px; border: 1px solid var(--s-border-strong); background: var(--s-panel); color: var(--s-text); cursor: pointer; font-size: 12px; font-weight: 600; }
.strata-text-btn:hover:not(:disabled) { border-color: var(--s-accent); color: var(--s-accent); }
.strata-text-btn:disabled { opacity: .55; cursor: default; }
.strata-text-btn.is-primary { background: var(--s-accent); border-color: var(--s-accent); color: light-dark(#fff, #062a22); }
.strata-text-btn.is-ghost { border-color: transparent; background: transparent; color: var(--s-accent); }
.strata-stage { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; min-height: 300px; margin-top: 16px; padding: 38px 24px; text-align: center; border-radius: 20px; border: 1px solid var(--s-border); background: var(--s-panel); box-shadow: var(--s-shadow); }
.strata-stage-mark { display: grid; place-items: center; width: 46px; height: 46px; margin-bottom: 4px; border-radius: 15px; background: var(--s-accent-soft); color: var(--s-accent); }
.strata-stage.is-error .strata-stage-mark { background: var(--s-danger-soft); color: var(--s-danger); }
.strata-stage h2 { margin: 0; font-size: 17px; font-weight: 650; }
.strata-stage p { max-width: 560px; margin: 0; color: var(--s-muted); font-size: 12px; line-height: 1.8; }
.strata-stage .strata-text-btn { margin-top: 9px; }
.strata-switch-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; padding: 11px 14px; border-radius: 14px; border: 1px solid var(--s-border); background: var(--s-panel); box-shadow: var(--s-shadow); }
.strata-switch-row:first-child { margin-top: 0; }
.strata-switch-row:not(:first-child) { margin-top: 14px; }
.strata-switch-label { font-size: 13px; font-weight: 650; }
/* 状态字固定宽槽位（最宽「进行中…」4 字）：内容变化不改槽宽，开关零位移 */
.strata-switch-state { flex-shrink: 0; width: 4em; font-size: 12px; font-weight: 600; color: var(--s-muted); }
.strata-switch-btn { position: relative; flex: 0 0 auto; width: 46px; height: 26px; padding: 0; border-radius: 999px; border: 1px solid var(--s-border-strong); background: var(--s-soft); cursor: pointer; }
.strata-switch-btn:hover:not(:disabled) { border-color: var(--s-accent); }
.strata-switch-btn:disabled { opacity: .55; cursor: default; }
.strata-switch-btn.is-on { background: var(--s-accent); border-color: var(--s-accent); }
.strata-switch-btn.is-pending { opacity: .6; }
.strata-switch-knob { position: absolute; top: 2px; left: 2px; width: 20px; height: 20px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(16, 24, 20, .35); transition: transform .18s ease; }
.strata-switch-btn.is-on .strata-switch-knob { transform: translateX(20px); }
.strata-switch-error { color: var(--s-danger); font-size: 12px; font-weight: 600; }
/* 开关在统计卡（hero）内时的形态：透明底、白字系，仅靠 hero 子树选择器覆盖 */
.strata-hero .strata-switch-row { padding: 0; border: 0; background: transparent; box-shadow: none; margin-top: auto; }
.strata-hero .strata-switch-label { color: #eafff8; }
.strata-hero .strata-switch-state { color: #eafff8; }
.strata-hero .strata-switch-btn { border-color: rgba(255, 255, 255, .55); background: rgba(255, 255, 255, .18); }
.strata-hero .strata-switch-btn:hover:not(:disabled) { border-color: #fff; }
.strata-hero .strata-switch-btn.is-on { background: #1fbf8f; border-color: #1fbf8f; }
.strata-hero .strata-switch-error { flex-basis: 100%; margin-top: 4px; color: #ffd9d4; text-align: right; }
.strata-spinner { width: 18px; height: 18px; border-radius: 50%; border: 2px solid currentColor; border-top-color: transparent; animation: strata-spin .9s linear infinite; }
 .strata-workspace { display: grid; grid-template-columns: minmax(290px, .82fr) minmax(0, 1.25fr); gap: 18px; align-items: stretch; margin-top: 17px; }
 .strata-board, .strata-detail { min-width: 0; position: sticky; top: 0; max-height: calc(100vh - 32px); overflow-y: auto; overscroll-behavior: contain; scrollbar-width: thin; border: 1px solid var(--s-border); border-radius: 18px; background: var(--s-panel); box-shadow: var(--s-shadow); }
 .strata-board { overflow-x: hidden; }
.strata-board-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 17px 17px 12px; }
.strata-section-title { margin: 0; font-size: 15px; font-weight: 650; letter-spacing: -.01em; }
.strata-section-hint { margin-top: 2px; color: var(--s-muted); font-size: 11px; }
.strata-sorts { display: inline-flex; gap: 2px; padding: 3px; border-radius: 10px; background: var(--s-soft); border: 1px solid var(--s-border); }
.strata-sort { padding: 4px 9px; border: 0; border-radius: 7px; background: transparent; color: var(--s-muted); cursor: pointer; font-size: 11px; font-weight: 550; white-space: nowrap; }
.strata-sort:hover { color: var(--s-text); }
.strata-sort.is-active { background: var(--s-panel); color: var(--s-accent); font-weight: 650; box-shadow: 0 1px 2px rgba(0, 0, 0, .08); }
.strata-board .strata-alert, .strata-board-empty { margin: 0 13px 12px; }
.strata-board-empty { padding: 20px 8px 24px; text-align: center; color: var(--s-muted); font-size: 12px; }
.strata-session-list { padding: 0 8px 8px; }
.strata-session-wrap { border-radius: 12px; }
.strata-session-row { display: flex; align-items: center; gap: 9px; padding: 10px 9px; border: 1px solid transparent; border-radius: 12px; cursor: pointer; transition: background .14s ease, border-color .14s ease; }
.strata-session-row:hover { background: var(--s-soft); }
.strata-session-row.is-selected { background: var(--s-accent-soft); border-color: color-mix(in srgb, var(--s-accent) 26%, transparent); }
.strata-rank { flex: none; width: 23px; text-align: center; font-size: 10px; font-weight: 650; color: var(--s-faint); font-variant-numeric: tabular-nums; }
.strata-session-row.is-selected .strata-rank { color: var(--s-accent); }
.strata-session-ident { flex: 1 1 auto; min-width: 0; }
.strata-session-name { display: block; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 13px; font-weight: 600; }
.strata-session-row.is-selected .strata-session-name { color: light-dark(#075c49, #8ef2d4); }
.strata-session-identity { display: block; margin-top: 3px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--s-accent); font-size: 10px; font-weight: 600; line-height: 1.5; }
.strata-session-id { display: block; margin-top: 2px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--s-faint); font: 10px/1.5 ui-monospace, SFMono-Regular, Consolas, monospace; }
.strata-session-net { flex: none; text-align: right; min-width: 61px; }
.strata-session-net span { display: block; font-size: 9px; color: var(--s-faint); letter-spacing: .03em; }
.strata-session-net strong { display: block; font-size: 13px; font-weight: 650; color: var(--s-accent); font-variant-numeric: tabular-nums; }
.strata-session-net strong.is-negative, .strata-fact-net strong.is-negative { color: var(--s-danger); }
.strata-session-count { flex: none; min-width: 40px; text-align: right; color: var(--s-muted); font-size: 10px; font-variant-numeric: tabular-nums; }
.strata-session-meter { display: block; width: 46px; height: 3px; margin-top: 4px; margin-left: auto; overflow: hidden; border-radius: 99px; background: var(--s-border); }
.strata-session-meter i { display: block; height: 100%; border-radius: inherit; background: var(--s-accent); opacity: .72; }
.strata-board-more { padding: 0 16px 14px; }
.strata-detail-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; min-height: 300px; padding: 30px; color: var(--s-muted); text-align: center; }
.strata-detail-empty strong { color: var(--s-text); font-size: 14px; }
.strata-detail-body { padding: 20px 21px 20px; }
.strata-detail-eyebrow { color: var(--s-accent); font-size: 10px; font-weight: 700; letter-spacing: .11em; text-transform: uppercase; }
.strata-detail-title { margin: 4px 0 0; font-size: 20px; font-weight: 680; line-height: 1.35; letter-spacing: -.015em; overflow-wrap: anywhere; }
.strata-detail-identity { display: inline-flex; align-items: center; max-width: 100%; margin-top: 7px; padding: 2px 8px; border-radius: 999px; background: var(--s-accent-soft); color: var(--s-accent); font-size: 10px; font-weight: 650; line-height: 1.6; overflow-wrap: anywhere; }
.strata-detail-idline { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 9px; margin-top: 7px; }
.strata-detail-id { min-width: 0; color: var(--s-faint); font: 10px/1.6 ui-monospace, SFMono-Regular, Consolas, monospace; overflow-wrap: anywhere; }
.strata-copy { display: inline-flex; align-items: center; gap: 4px; padding: 2px 7px; border: 1px solid var(--s-border); border-radius: 6px; background: var(--s-soft); color: var(--s-muted); cursor: pointer; font-size: 10px; white-space: nowrap; }
.strata-copy:hover { color: var(--s-accent); border-color: var(--s-accent); }
.strata-detail-metrics { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin-top: 16px; }
.strata-detail-metric { min-width: 0; padding: 10px 11px; border: 1px solid var(--s-border); border-radius: 11px; background: var(--s-soft); }
.strata-detail-metric span { display: block; color: var(--s-muted); font-size: 10px; }
.strata-detail-metric strong { display: block; margin-top: 2px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-size: 16px; font-weight: 650; font-variant-numeric: tabular-nums; }
.strata-detail-metric.is-accent { background: var(--s-accent-soft); border-color: color-mix(in srgb, var(--s-accent) 20%, transparent); }
.strata-detail-metric.is-accent strong { color: var(--s-accent); }
.strata-detail-metric strong.is-negative { color: var(--s-danger); }
.strata-detail-meta { display: flex; flex-wrap: wrap; gap: 5px 11px; margin-top: 9px; color: var(--s-faint); font-size: 10px; }
.strata-facts-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; margin: 19px 0 9px; padding-top: 15px; border-top: 1px solid var(--s-border); }
.strata-facts-head strong { font-size: 12px; font-weight: 650; }
.strata-facts-head span { color: var(--s-faint); font-size: 10px; font-variant-numeric: tabular-nums; }
.strata-facts-note { margin-bottom: 9px; }
.strata-fact { margin-top: 8px; padding: 13px 14px 12px; border: 1px solid var(--s-border); border-radius: 13px; background: var(--s-soft); transition: border-color .15s ease; }
.strata-fact:hover { border-color: var(--s-border-strong); }
.strata-fact-top { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; color: var(--s-faint); font-size: 10px; }
.strata-fact-index { color: var(--s-text); font-size: 11px; font-weight: 650; }
.strata-fact-seq { padding: 1px 5px; border-radius: 5px; background: var(--s-panel); font: 9px/1.6 ui-monospace, SFMono-Regular, Consolas, monospace; }
.strata-fact-time { margin-left: auto; white-space: nowrap; font-variant-numeric: tabular-nums; }
.strata-fact-main { display: grid; grid-template-columns: auto minmax(70px, 1fr) auto; align-items: end; gap: 3px 13px; margin-top: 9px; }
.strata-fact-net span { display: block; color: var(--s-muted); font-size: 10px; }
.strata-fact-net strong { display: inline-block; min-width: 43px; color: var(--s-accent); font-size: 20px; line-height: 1.25; font-weight: 700; font-variant-numeric: tabular-nums; }
.strata-fact-ratio { align-self: center; justify-self: end; text-align: right; }
.strata-bar { height: 5px; margin-bottom: 5px; overflow: hidden; border-radius: 99px; background: var(--s-border); }
.strata-bar i { display: block; height: 100%; min-width: 0; border-radius: inherit; background: var(--s-accent); opacity: .8; }
.strata-bar i.is-negative { background: var(--s-danger); }
.strata-fact-ratio span { display: block; color: var(--s-faint); font-size: 9px; white-space: nowrap; }
.strata-fact-ratio strong { display: block; font-size: 11px; font-weight: 650; font-variant-numeric: tabular-nums; color: var(--s-text); }
.strata-fact-ratio strong.is-negative { color: var(--s-danger); }
.strata-fact-ratio strong.is-neutral { color: var(--s-faint); font-weight: 500; }
.strata-fact-flow { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 8px; margin-top: 9px; color: var(--s-muted); font-size: 10px; }
.strata-fact-flow b { color: var(--s-text); font-weight: 600; font-variant-numeric: tabular-nums; }
.strata-fact-flow .arrow { color: var(--s-faint); }
.strata-fact-actions { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; padding-top: 8px; border-top: 1px dashed var(--s-border); }
.strata-summary-toggle { display: inline-flex; align-items: center; gap: 5px; padding: 3px 0; border: 0; background: transparent; color: var(--s-accent); cursor: pointer; font-size: 11px; font-weight: 600; }
.strata-summary-toggle:hover { text-decoration: underline; }
.strata-summary-toggle svg { transition: transform .15s ease; }
.strata-summary-toggle[aria-expanded="true"] svg { transform: rotate(180deg); }
.strata-summary-body { margin-top: 9px; padding: 11px 12px; border-radius: 9px; border: 1px solid var(--s-border); background: var(--s-panel); animation: strata-reveal .16s ease-out; }
@keyframes strata-reveal { from { opacity: 0; transform: translateY(-2px); } to { opacity: 1; transform: none; } }
.strata-summary-label { margin-bottom: 6px; color: var(--s-faint); font-size: 9px; font-weight: 650; letter-spacing: .08em; text-transform: uppercase; }
.strata-summary-body pre { margin: 0; max-height: 310px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--s-text); font: 12px/1.8 "Segoe UI", "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif; }
.strata-summary-state { display: flex; align-items: flex-start; gap: 8px; flex-wrap: wrap; color: var(--s-muted); font-size: 11px; line-height: 1.75; }
.strata-summary-state .strata-spinner { flex: none; width: 12px; height: 12px; margin-top: 3px; border-width: 1.5px; color: var(--s-accent); }
.strata-summary-state.is-error { color: var(--s-danger); }
.strata-summary-state .strata-text-btn { margin-left: auto; }
.strata-skeleton { display: grid; gap: 8px; }
.strata-skeleton i { display: block; height: 11px; border-radius: 6px; background: linear-gradient(90deg, var(--s-border) 20%, var(--s-border-strong) 50%, var(--s-border) 80%); background-size: 200% 100%; animation: strata-shimmer 1.25s linear infinite; }
.strata-skeleton i:nth-child(2) { width: 72%; }
.strata-skeleton i:nth-child(3) { width: 45%; }
@keyframes strata-shimmer { to { background-position: -200% 0; } }
.strata-facts-more { margin-top: 10px; text-align: center; }
.strata-facts-pager { display: flex; align-items: center; gap: 10px; margin-top: 10px; }
.strata-facts-pager-info { color: var(--s-muted); font-size: 12px; font-variant-numeric: tabular-nums; }
.strata-empty-inline { padding: 15px 8px; text-align: center; color: var(--s-muted); font-size: 11px; line-height: 1.8; }
.strata-inline-detail { display: none; }
.strata-trend { margin-top: 18px; border: 1px solid var(--s-border); border-radius: 16px; background: var(--s-panel); box-shadow: var(--s-shadow); }
.strata-trend summary { display: flex; align-items: center; gap: 9px; padding: 14px 17px; cursor: pointer; list-style: none; border-radius: 16px; }
.strata-trend summary::-webkit-details-marker { display: none; }
.strata-trend summary::before { content: "›"; display: inline-block; width: 13px; color: var(--s-muted); font-size: 19px; line-height: 1; transform: rotate(0deg); transition: transform .15s ease; }
.strata-trend[open] summary::before { transform: rotate(90deg); }
.strata-trend summary .title { font-size: 13px; font-weight: 650; }
.strata-trend summary .hint { color: var(--s-muted); font-size: 11px; }
.strata-trend summary .badge { margin-left: auto; padding: 2px 7px; border-radius: 99px; background: var(--s-soft); color: var(--s-muted); font-size: 10px; white-space: nowrap; }
.strata-trend-body { padding: 0 17px 15px; }
.strata-trend-row { display: grid; grid-template-columns: 88px minmax(80px, 1fr) auto; align-items: center; gap: 12px; padding: 9px 0; border-top: 1px solid var(--s-border); }
.strata-trend-day { color: var(--s-muted); font-size: 11px; font-variant-numeric: tabular-nums; }
.strata-trend-bar { height: 4px; overflow: hidden; border-radius: 99px; background: var(--s-border); }
.strata-trend-bar i { display: block; height: 100%; border-radius: inherit; background: var(--s-accent); opacity: .7; }
.strata-trend-stats { display: flex; align-items: baseline; justify-content: flex-end; flex-wrap: wrap; gap: 3px 9px; font-size: 11px; font-variant-numeric: tabular-nums; }
.strata-trend-stats b { color: var(--s-accent); font-weight: 650; }
.strata-trend-stats span { color: var(--s-muted); font-size: 10px; }
.strata-trend-foot { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; padding-top: 10px; }
.strata-foot-note { margin-top: 14px; color: var(--s-faint); font-size: 10px; text-align: center; }
@container (max-width: 860px) {
  .strata-stats-shell { padding: 15px 14px 28px; }
  .strata-settings-cards { grid-template-columns: 1fr; }
  .strata-hero { padding: 20px 19px 18px; border-radius: 18px; }
  .strata-hero-side { width: 100%; flex-direction: row; align-items: center; justify-content: space-between; flex-wrap: wrap; padding-top: 0; }
  .strata-hero-updated { text-align: left; }
   .strata-workspace { display: block; margin-top: 13px; }
   .strata-board { position: static; max-height: none; overflow: visible; }
  .strata-detail { display: none; }
  .strata-session-list { padding-bottom: 9px; }
  .strata-session-row.is-selected { border-bottom-left-radius: 0; border-bottom-right-radius: 0; border-bottom-color: transparent; }
  .strata-inline-detail { display: block; margin: -1px 0 8px; padding: 0 10px 3px; border: 1px solid color-mix(in srgb, var(--s-accent) 26%, transparent); border-top: 0; border-radius: 0 0 12px 12px; background: var(--s-accent-soft); }
  .strata-inline-detail .strata-detail-body { padding: 4px 3px 12px; }
  .strata-inline-detail .strata-detail-eyebrow, .strata-inline-detail .strata-detail-title, .strata-inline-detail .strata-detail-idline { display: none; }
  .strata-inline-detail .strata-detail-metrics { margin-top: 8px; }
  .strata-inline-detail .strata-detail-metric { background: light-dark(rgba(255, 255, 255, .64), rgba(20, 26, 34, .58)); }
  .strata-inline-detail .strata-facts-head { margin-top: 13px; padding-top: 11px; }
  .strata-inline-detail .strata-fact { background: light-dark(#fff, #171d26); }
  .strata-trend { margin-top: 13px; }
  .strata-trend-row { grid-template-columns: 76px minmax(48px, 1fr) auto; gap: 8px; }
}
@container (max-width: 460px) {
  .strata-hero-number { font-size: 38px; }
  .strata-hero-facts { gap: 9px 18px; }
  .strata-session-count { display: none; }
  .strata-detail-metrics { gap: 5px; }
  .strata-detail-metric { padding: 8px; }
  .strata-detail-metric strong { font-size: 14px; }
  .strata-fact-main { grid-template-columns: auto minmax(40px, 1fr); }
  .strata-fact-ratio { grid-column: 1 / -1; justify-self: stretch; display: flex; align-items: center; gap: 8px; text-align: left; }
  .strata-fact-ratio .strata-bar { flex: 1; margin: 0; }
  .strata-trend summary .hint { display: none; }
  .strata-trend-row { grid-template-columns: 70px minmax(30px, 1fr); }
  .strata-trend-stats { grid-column: 1 / -1; justify-content: flex-start; padding-top: 2px; }
}
@media (prefers-reduced-motion: reduce) {
  .strata-stats-root *, .strata-stats-root *::before, .strata-stats-root *::after { animation-duration: .001ms !important; transition-duration: .001ms !important; }
}
.strata-settings-entry { display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 10px; border: 1px solid var(--s-border-strong); background: var(--s-panel); color: var(--s-text); cursor: pointer; font-size: 12px; font-weight: 600; transition: border-color .15s ease, color .15s ease, background .15s ease; }
.strata-settings-entry:hover { border-color: var(--s-accent); color: var(--s-accent); }
.strata-settings-entry.is-on-dark { border-color: rgba(255, 255, 255, .24); background: rgba(255, 255, 255, .12); color: #f3fffb; backdrop-filter: blur(4px); }
.strata-settings-entry.is-on-dark:hover { border-color: rgba(255, 255, 255, .36); background: rgba(255, 255, 255, .20); color: #fff; }
.strata-settings { display: flex; flex-direction: column; gap: 14px; }
.strata-settings-cards { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; align-items: start; }
.strata-settings-head { display: flex; align-items: center; gap: 14px; }
.strata-settings-title { margin: 0; font-size: 17px; font-weight: 650; }
.strata-settings-card { padding: 16px 18px; border-radius: 16px; border: 1px solid var(--s-border); background: var(--s-panel); box-shadow: var(--s-shadow); display: flex; flex-direction: column; gap: 10px; }
.strata-settings-label { font-weight: 650; font-size: 13px; }
.strata-threshold-current { color: var(--s-muted); font-size: 12px; }
.strata-threshold-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.strata-threshold-input { width: 130px; padding: 7px 10px; border-radius: 9px; border: 1px solid var(--s-border-strong); background: var(--s-soft); color: var(--s-text); font: inherit; }
.strata-threshold-input:disabled { opacity: .55; }
.strata-threshold-unit { color: var(--s-muted); font-size: 12px; }
.strata-threshold-presets { display: flex; gap: 8px; flex-wrap: wrap; }
.strata-preset { padding: 5px 12px; border-radius: 999px; border: 1px solid var(--s-border); background: var(--s-soft); color: var(--s-text); cursor: pointer; font-size: 12px; }
.strata-preset:hover:not(:disabled) { border-color: var(--s-border-strong); }
.strata-preset:disabled { opacity: .55; cursor: default; }
.strata-threshold-range { color: var(--s-faint); font-size: 11px; }
.strata-threshold-error { color: var(--s-danger); font-size: 12px; }
.strata-threshold-saved { color: var(--s-accent); font-size: 12px; }
.strata-threshold-notes { color: var(--s-muted); font-size: 12px; display: flex; flex-direction: column; gap: 4px; }
.strata-threshold-notes p { margin: 0; }
.strata-session-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; margin-bottom: 14px; }
.strata-session-head .strata-eyebrow { color: var(--s-accent); }
.strata-session-title { margin: 4px 0 0; font-size: 19px; font-weight: 650; }
.strata-session-hero { display: flex; gap: 22px; flex-wrap: wrap; padding: 20px 22px; border-radius: 20px; color: #edfff9; background: radial-gradient(420px 220px at 88% -30%, rgba(156, 255, 224, .22), transparent 70%), linear-gradient(130deg, #0a5b4c 0%, #0a7a62 48%, #0f9878 100%); box-shadow: 0 10px 28px rgba(6, 80, 64, .22), inset 0 1px 0 rgba(255, 255, 255, .13); margin-bottom: 16px; }
.strata-session-hero .strata-hero-fact strong { display: block; margin-top: 2px; font-size: 16px; }
.strata-session-hero .strata-hero-fact.is-accent strong { color: #8dffd9; }
.strata-session-zero-note { margin: 6px 0 0; color: rgba(235, 255, 249, .76); font-size: 12px; width: 100%; }
.strata-session-facts { display: flex; flex-direction: column; gap: 10px; }
.strata-session-facts .strata-fact { background: var(--s-panel); box-shadow: var(--s-shadow); }
`;

    function installStatsStyles(scope) {
      try {
        const doc = scope && scope.document;
        if (!doc || !doc.head || typeof doc.createElement !== 'function') return;
        const existing = typeof doc.getElementById === 'function' ? doc.getElementById('strata-stats-styles') : null;
        if (existing) { existing.textContent = STATS_CSS; return; }
        const style = doc.createElement('style');
        style.id = 'strata-stats-styles';
        style.textContent = STATS_CSS;
        doc.head.appendChild(style);
      } catch { /* 样式注入失败时仍可依靠语义结构阅读 */ }
    }

    function icon(name, size) {
      const common = {
        width: size || 14, height: size || 14, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      };
      if (name === 'refresh') return h('svg', common, h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7' }));
      if (name === 'copy') return h('svg', common, h('rect', { x: 8, y: 8, width: 11, height: 11, rx: 2 }), h('path', { d: 'M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2' }));
      if (name === 'chevron') return h('svg', common, h('path', { d: 'm6 9 6 6 6-6' }));
      if (name === 'gear') return h('svg', common, h('circle', { cx: 12, cy: 12, r: 3.4 }), h('path', { d: 'M12 2.8v3M12 18.2v3M2.8 12h3M18.2 12h3M5.5 5.5l2.1 2.1M16.4 16.4l2.1 2.1M18.5 5.5l-2.1 2.1M7.6 16.4l-2.1 2.1' }));
      if (name === 'pulse') return h('svg', common, h('path', { d: 'M3 12h4l2.5-6 4.5 12 2.5-6H21' }));
      if (name === 'empty') return h('svg', common, h('path', { d: 'M4 7h16M4 12h10M4 17h7' }));
      return null;
    }

    function displayTokens(value) {
      return typeof value === 'number' && Number.isFinite(value) ? fmtTokens(value) : '—';
    }

    /** 精确整数千分位写法，仅用于悬停 title；非有限数回退破折号。 */
    function fmtExactTokens(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
      const rounded = Math.round(value);
      const sign = rounded < 0 ? '-' : '';
      const digits = String(Math.abs(rounded)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
      return sign + digits;
    }

    function isNegative(value) {
      return typeof value === 'number' && Number.isFinite(value) && value < 0;
    }

    function fmtLocalTime(value) {
      if (value === null || value === undefined || value === '') return '—';
      const ms = timeMilliseconds(value);
      if (!Number.isFinite(ms)) return '时间格式异常';
      const date = new Date(ms);
      if (Number.isNaN(date.getTime())) return '时间格式异常';
      const pad = (n) => String(n).padStart(2, '0');
      return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
        + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
    }

    function shortSessionId(sessionId) {
      const text = typeof sessionId === 'string' ? sessionId : '';
      return text.length > 12 ? text.slice(0, 8) : text;
    }

    function isSubagentSession(session) {
      return !!(session && session.sessionKind === 'subagent');
    }

    function sessionDisplayName(session) {
      const name = session && typeof session.name === 'string' ? session.name.trim() : '';
      if (name) return name;
      const shortId = shortSessionId(session && session.sessionId);
      const base = isSubagentSession(session) ? '未命名子代理' : '未命名会话';
      return shortId ? base + ' · ' + shortId : base;
    }

    function sessionIdentityLabel(session) {
      if (!isSubagentSession(session)) return null;
      const parentName = typeof session.parentSessionName === 'string' ? session.parentSessionName.trim() : '';
      const parentId = typeof session.parentSessionId === 'string' ? session.parentSessionId.trim() : '';
      return '子代理 · 父会话 ' + (parentName || (parentId ? shortSessionId(parentId) : '未知'));
    }

    /** 净节省占比只在压缩前合计为正且净节省有限时计算；负值如实写成净增。 */
    function netRatio(fact) {
      const gross = fact && fact.grossTokens;
      const net = fact && fact.netTokens;
      if (typeof gross !== 'number' || !Number.isFinite(gross) || gross <= 0
        || typeof net !== 'number' || !Number.isFinite(net)) {
        return { text: '—', negative: false, percent: 0 };
      }
      const rounded = Math.round(net / gross * 100);
      const magnitude = Math.abs(rounded);
      if (rounded < 0) return { text: '净增 ' + magnitude + '%', negative: true, percent: 0 };
      const width = Math.max(0, Math.min(100, net / gross * 100));
      return { text: '省约 ' + rounded + '%', negative: false, percent: width };
    }

    function StrataStatsImpl(props, mode) {
      const [, forceRender] = React.useState(0);
      const controllerRef = React.useRef(null);
      const mountedRef = React.useRef(false);
      const detailRef = React.useRef(null);
      const autoSelectedRef = React.useRef(false);
      const [copied, setCopied] = React.useState('');
      const [subView, setSubView] = React.useState('stats');
      const [growthInput, setGrowthInput] = React.useState('');
      const [growthEdited, setGrowthEdited] = React.useState(false);
      const [growthLocalError, setGrowthLocalError] = React.useState(null);
      const [growthSaved, setGrowthSaved] = React.useState(false);
      const [, setProbeTick] = React.useState(0);
      const [jumpHidden, setJumpHidden] = React.useState(false);
      const hostSlots = props && props.strataSlots;
      const viewSessionId = props && props.sessionId;
      const sessionMode = mode === 'session';
      const validSessionId = sessionMode && typeof viewSessionId === 'string' && viewSessionId.length > 0 ? viewSessionId : null;
      if (controllerRef.current !== null && sessionMode && controllerRef.current.__fixed !== viewSessionId) {
        controllerRef.current.stop();
        controllerRef.current = null;
      }
      // 会话模式但 sessionId 尚未到达时不建控制器：空窗期只显定位占位，不误发全局 page 读。
      if (controllerRef.current === null && (!sessionMode || validSessionId)) {
        const scope = typeof window !== 'undefined' ? window : globalThis;
        const transport = createStatsTransport(scope);
        const created = createStatsController(transport, () => {
          if (mountedRef.current) forceRender((n) => n + 1);
        }, sessionMode ? { fixedSessionId: validSessionId } : undefined);
        created.__fixed = sessionMode ? viewSessionId : undefined;
        controllerRef.current = created;
      }
      const controller = controllerRef.current;
      React.useEffect(() => {
        if (!controller) return undefined;
        mountedRef.current = true;
        controller.start();
        return () => {
          mountedRef.current = false;
          controller.stop();
        };
      }, [controller]);
      // 仅在本页签挂载期间接管当前会话的输入区。宿主保持默认输入区挂载但隐藏，
      // 草稿不丢；切回聊天或切到别的页签时卸载即释放，审批/提问等更靠前的接管
      // 仍优先命中，本条目只挡住默认输入区。
      React.useEffect(() => {
        if (mode !== 'session') return undefined;
        if (!hostSlots || typeof hostSlots.register !== 'function' || typeof viewSessionId !== 'string') return undefined;
        const release = hostSlots.register({
          name: 'conversation.composer',
          priority: 100,
          select: (owner) => owner && owner.sessionId === viewSessionId ? true : null,
        }, () => null);
        return () => {
          if (typeof release === 'function') release();
        };
      }, [hostSlots, viewSessionId]);
      installStatsStyles(typeof window !== 'undefined' ? window : globalThis);

      const state = controller ? controller.getState() : initialStatsState();
      const page = state.page;
      // 旧快照只在成功读取后存在；之后即使手动刷新失败或库暂时不可用，
      // 也继续画出这份快照，只在上方加状态说明，不抹掉已有数字。
      const hasSnapshot = page !== null && page !== undefined;
      const rollup = hasSnapshot && page.rollup ? page.rollup : null;
      const ready = hasSnapshot && rollup !== null;
      const progress = hasSnapshot ? (page.progress || null) : state.progress;
      const sessions = state.sessions || [];
      const selectedId = state.selectedSessionId;
      const selectedSession = selectedId ? sessions.find((item) => item.sessionId === selectedId) || null : null;
      const trendDays = groupFactsByDay(state.trend.rows);

      React.useEffect(() => {
        if (mode !== 'global') return;
        if (!autoSelectedRef.current && ready && !selectedId && sessions.length > 0) {
          autoSelectedRef.current = true;
          controller.selectSession(sessions[0].sessionId);
        }
      }, [ready, selectedId, sessions.length]);

      React.useEffect(() => {
        if (mode !== 'global') return;
        const node = detailRef.current;
        if (node && typeof node.scrollTo === 'function') node.scrollTo(0, 0);
        else if (node) node.scrollTop = 0;
        if (copied) setCopied('');
      }, [selectedId]);

      // 阈值输入预填：进入设置且用户未编辑时按当前生效值以 k 为单位填入。
      React.useEffect(() => {
        if (sessionMode || subView !== 'settings' || growthEdited) return;
        const current = state.growthTokens;
        if (typeof current === 'number' && Number.isFinite(current)) setGrowthInput(String(current / 1000));
      }, [subView, state.growthTokens, growthEdited, sessionMode]);

      // 保存成功闪存条 3 秒后自动消失。
      React.useEffect(() => {
        if (!growthSaved) return undefined;
        const timer = setTimeout(() => setGrowthSaved(false), 3000);
        return () => clearTimeout(timer);
      }, [growthSaved]);

      // 会话页签探针订阅：main 槽条目变化时触发重渲染重新探读（同步探针在渲染期完成）。
      React.useEffect(() => {
        if (mode !== 'session') return undefined;
        if (!hostSlots || typeof hostSlots.subscribe !== 'function') return undefined;
        const off = hostSlots.subscribe('main', () => setProbeTick((n) => n + 1));
        return () => {
          if (typeof off === 'function') off();
        };
      }, [hostSlots]);

      function copySessionId(sessionId) {
        const scope = typeof window !== 'undefined' ? window : globalThis;
        const clipboard = scope && scope.navigator && scope.navigator.clipboard;
        if (clipboard && typeof clipboard.writeText === 'function') {
          Promise.resolve(clipboard.writeText(sessionId)).then(() => {
            if (mountedRef.current) setCopied('已复制');
          }).catch(() => {
            if (mountedRef.current) setCopied('复制失败，请手动选择 ID');
          });
        } else {
          setCopied('复制不可用，请手动选择 ID');
        }
      }

      function retryButton(label, action, disabled, primary) {
        return h('button', {
          type: 'button', className: 'strata-text-btn' + (primary ? ' is-primary' : ''),
          onClick: action, disabled: !!disabled,
        }, label);
      }

      function alertRow(key, message, onRetry, tone) {
        return h('div', { key, className: 'strata-alert' + (tone ? ' ' + tone : ''), role: tone === 'is-danger' ? 'alert' : undefined },
          h('span', null, message),
          onRetry ? retryButton('重试', onRetry) : null);
      }

      function renderCompressionSwitch(forceDisabled) {
        const known = typeof state.compressionEnabled === 'boolean';
        const checked = known ? state.compressionEnabled : false;
        const pending = !!state.compressionPending;
        const disabled = !!forceDisabled || !known || pending;
        const stateText = pending ? '进行中…' : !known ? '未知' : (checked ? '开启' : '关闭');
        return h('div', { key: 'compression-switch', className: 'strata-switch-row' },
          h('span', { className: 'strata-switch-label' }, '插件压缩'),
          h('button', {
            type: 'button', role: 'switch',
            'aria-checked': known ? (checked ? 'true' : 'false') : undefined,
            'aria-label': '插件压缩开关',
            className: 'strata-switch-btn' + (checked ? ' is-on' : '') + (pending ? ' is-pending' : ''),
            disabled, onClick: () => controller.toggleCompression(),
            title: '切换插件压缩总开关（立即对所有会话生效）',
          }, h('span', { className: 'strata-switch-knob', 'aria-hidden': 'true' }, '')),
          h('span', { className: 'strata-switch-state' }, stateText),
          state.compressionError
            ? h('span', { className: 'strata-switch-error', role: 'alert' }, '切换失败：' + state.compressionError.message)
            : null);
      }

      function exactTitle(value) {
        return typeof value === 'number' && Number.isFinite(value)
          ? '精确值 ' + fmtExactTokens(value) + ' tokens'
          : undefined;
      }

      function renderSettingsEntry(onDark) {
        return h('button', {
          type: 'button', className: onDark ? 'strata-settings-entry is-on-dark' : 'strata-settings-entry', key: 'settings-entry',
          'aria-label': '打开设置', title: '压缩设置',
          onClick: () => setSubView('settings'),
        }, icon('gear', 15), '设置');
      }

      function renderSettingsView() {
        const growth = state.growthTokens;
        const growthKnown = typeof growth === 'number' && Number.isFinite(growth);
        const saveReady = page !== null && page !== undefined && growthKnown && state.availability === 'ready';
        const pending = !!state.growthPending;
        const errorText = growthLocalError || (state.growthError ? state.growthError.message : null);
        function submitGrowth(tokens) {
          if (pending || !saveReady) return;
          Promise.resolve(controller.saveGrowthTokens(tokens)).then((ok) => {
            if (ok === true && mountedRef.current) {
              setGrowthEdited(false);
              setGrowthSaved(true);
            }
          });
        }
        function submitInput() {
          const k = parseFloat(growthInput);
          if (!Number.isFinite(k) || k < 5 || k > 1000) {
            setGrowthLocalError('提醒阈值需在 5–1000k 之间');
            return;
          }
          setGrowthLocalError(null);
          submitGrowth(Math.round(k * 1000));
        }
        function applyPreset(kText) {
          setGrowthInput(kText);
          setGrowthEdited(true);
          setGrowthLocalError(null);
        }
        return h('div', { className: 'strata-settings' },
          h('div', { className: 'strata-settings-head' },
            retryButton('← 返回统计', () => setSubView('stats')),
            h('h2', { className: 'strata-settings-title' }, '压缩设置')),
          h('div', { className: 'strata-settings-cards' },
            h('div', { className: 'strata-settings-card' }, renderCompressionSwitch(false)),
            h('div', { className: 'strata-settings-card' },
            h('div', { className: 'strata-settings-label' }, '上下文增长提醒阈值'),
            h('div', { className: 'strata-threshold-current' }, growthKnown ? '当前 ' + fmtTokens(growth) + ' tokens' : '当前值未知'),
            h('div', { className: 'strata-threshold-row' },
              h('input', {
                type: 'text', className: 'strata-threshold-input',
                'aria-label': '提醒阈值（k tokens）',
                value: growthInput, disabled: pending || !saveReady,
                onChange: (event) => {
                  setGrowthInput(event && event.target ? String(event.target.value) : '');
                  setGrowthEdited(true);
                  setGrowthLocalError(null);
                },
              }),
              h('span', { className: 'strata-threshold-unit' }, 'k tokens'),
              h('button', {
                type: 'button', className: 'strata-text-btn is-primary',
                disabled: pending || !saveReady, onClick: submitInput,
              }, '保存阈值')),
            h('div', { className: 'strata-threshold-presets' },
              h('button', {
                type: 'button', className: 'strata-preset',
                disabled: pending || !saveReady, onClick: () => applyPreset('50'),
              }, '50k'),
              h('button', {
                type: 'button', className: 'strata-preset',
                disabled: pending || !saveReady, onClick: () => applyPreset('100'),
              }, '100k'),
              h('button', {
                type: 'button', className: 'strata-preset',
                disabled: pending || !saveReady, onClick: () => submitGrowth(50000),
              }, '恢复默认（50k）')),
            h('div', { className: 'strata-threshold-range' }, '范围 5–1000k tokens（5000–1000000），支持小数如 12.5k'),
            errorText
              ? h('div', { className: 'strata-threshold-error', role: 'alert' }, errorText)
              : null,
            growthSaved
              ? h('div', { className: 'strata-threshold-saved', role: 'status' }, '已保存。')
              : null,
            h('div', { className: 'strata-threshold-notes' },
              h('p', null, '当前会话上下文较小时，提醒阈值会自动下调到窗口的四分之一。'),
              h('p', null, '关闭插件压缩时阈值仍保留，可预先设定。'),
              h('p', null, '保存后从下一轮判定起生效。')))));
      }

      function probeReady() {
        const slots = props && props.strataSlots;
        if (!slots || typeof slots.entries !== 'function') return false;
        try {
          const list = slots.entries('main');
          return Array.isArray(list) && list.some((entry) => entry && entry.options && entry.options.key === 'dsh-context-strata');
        } catch {
          return false;
        }
      }

      function renderSessionShell() {
        const hero = state.hero;
        const hostLayout = props && props.strataLayout;
        const canJump = !jumpHidden && !!hostLayout && probeReady();
        const parts = [];
        parts.push(h('header', { key: 'session-head', className: 'strata-session-head' },
          h('div', null,
            h('div', { className: 'strata-eyebrow' }, 'dsh-context-strata · 当前会话'),
            h('h2', { className: 'strata-session-title' }, '当前会话')),
          h('div', { className: 'strata-hero-actions' },
            retryButton(state.loading ? '读取中…' : '刷新', () => controller.retry(), !!state.loading),
            canJump
              ? h('button', {
                type: 'button', className: 'strata-text-btn', key: 'jump-all',
                onClick: () => {
                  try {
                    hostLayout.selectPanel('dsh-context-strata');
                  } catch {
                    setJumpHidden(true);
                  }
                },
              }, '查看全部统计 →')
              : null)));
        if (state.heroError) {
          parts.push(alertRow('session-hero-error', '本会话统计读取失败：' + state.heroError, () => controller.retry(), 'is-danger'));
        }
        if (hero) {
          parts.push(h('div', { key: 'session-hero', className: 'strata-session-hero' },
            h('div', { className: 'strata-hero-fact is-accent' },
              h('span', null, '净节省'),
              h('strong', { title: exactTitle(hero.netSum) }, displayTokens(hero.netSum))),
            h('div', { className: 'strata-hero-fact' },
              h('span', null, '压缩前'),
              h('strong', { title: exactTitle(hero.grossSum) }, displayTokens(hero.grossSum))),
            h('div', { className: 'strata-hero-fact' },
              h('span', null, '摘要'),
              h('strong', { title: exactTitle(hero.summarySum) }, displayTokens(hero.summarySum))),
            h('div', { className: 'strata-hero-fact' },
              h('span', null, '次数'),
              h('strong', null, fmtCount(hero.compressCount) + ' 次')),
            h('div', { className: 'strata-hero-fact' },
              h('span', null, '最近完成'),
              h('strong', { title: fmtTime(hero.lastCompletedAt) }, fmtLocalTime(hero.lastCompletedAt)))));
        } else if (!state.heroError && state.heroLoaded) {
          parts.push(h('div', { key: 'session-zero', className: 'strata-session-hero is-empty' },
            h('div', { className: 'strata-hero-fact is-accent' },
              h('span', null, '净节省'),
              h('strong', null, '0')),
            h('p', { className: 'strata-session-zero-note' }, '本会话还没有压缩记录')));
        } else if (!state.heroError) {
          parts.push(h('div', { key: 'session-hero-loading', className: 'strata-session-hero is-empty', role: 'status' },
            h('p', { className: 'strata-session-zero-note' }, '正在读取本会话概况…')));
        }
        const facts = state.facts.rows || [];
        const factsSlice = factsPageSlice();
        if (state.facts.error) {
          parts.push(alertRow('session-facts-error', '逐笔记录读取失败：' + state.facts.error + (facts.length > 0 ? '。下方保留已加载记录。' : ''), () => controller.retryFacts(), 'is-danger'));
        }
        if (facts.length > 0) {
          parts.push(h('div', { key: 'session-facts', className: 'strata-session-facts' },
            h('div', { className: 'strata-facts-head' },
              h('strong', null, '逐笔压缩记录'),
              h('span', null, '已加载 ' + facts.length + ' 条')),
            factsSlice.rows.map((fact, i) => renderFact(viewSessionId, fact, factsSlice.offset + i)),
            renderFactsPager(factsSlice)));
        } else if (state.facts.loading) {
          parts.push(h('div', { key: 'session-facts-loading', className: 'strata-empty-inline', role: 'status' }, '正在读取本会话的压缩记录…'));
        }
        if (state.facts.nextCursor && factsSlice.page >= factsSlice.totalPages) {
          parts.push(h('div', { key: 'session-facts-more', className: 'strata-facts-more' },
            retryButton(state.facts.loading ? '正在加载…' : '加载更多明细', () => controller.loadMoreFacts(), state.facts.loading)));
        }
        return parts;
      }

      function renderSummary(sessionId, fact) {
        const key = sessionId + '\u0000' + fact.compactionId;
        const entry = state.summaries[key];
        if (!entry || !entry.open) return null;
        if (entry.status === 'loading') {
          return h('div', { className: 'strata-summary-body', key: 'summary' },
            h('div', { className: 'strata-summary-label' }, '当时摘要'),
            h('div', { className: 'strata-summary-state', role: 'status' },
              h('span', { className: 'strata-spinner', 'aria-hidden': 'true' }),
              h('span', null, '正在读取原始会话日志中的当时摘要…')));
        }
        if (entry.status === 'ready') {
          return h('div', { className: 'strata-summary-body', key: 'summary' },
            h('div', { className: 'strata-summary-label' }, '当时摘要正文 · 来自原始会话日志'),
            h('pre', null, entry.text));
        }
        return h('div', { className: 'strata-summary-body', key: 'summary' },
          h('div', { className: 'strata-summary-label' }, '当时摘要'),
          h('div', { className: 'strata-summary-state is-error', role: 'status' },
            h('span', null, entry.message || '暂时无法读取当时摘要'),
            entry.retryable
              ? retryButton('重试读取', () => controller.retrySummary(sessionId, fact.compactionId))
              : null));
      }

      function factsPageSlice() {
        const all = state.facts.rows || [];
        const totalPages = Math.max(1, Math.ceil(all.length / FACTS_PAGE_SIZE));
        const page = Math.min(Math.max(1, state.factsPage || 1), totalPages);
        const offset = (page - 1) * FACTS_PAGE_SIZE;
        return { total: all.length, totalPages, page, offset, rows: all.slice(offset, offset + FACTS_PAGE_SIZE) };
      }

      function renderFactsPager(slice) {
        if (slice.totalPages <= 1) return null;
        return h('div', { className: 'strata-facts-pager' },
          h('button', {
            type: 'button', className: 'strata-text-btn', key: 'pager-prev',
            disabled: slice.page <= 1, onClick: () => controller.setFactsPage(slice.page - 1),
          }, '上一页'),
          h('span', { className: 'strata-facts-pager-info', key: 'pager-info' },
            '第 ' + slice.page + ' / ' + slice.totalPages + ' 页 · 共 ' + slice.total + ' 条'),
          h('button', {
            type: 'button', className: 'strata-text-btn', key: 'pager-next',
            disabled: slice.page >= slice.totalPages, onClick: () => controller.setFactsPage(slice.page + 1),
          }, '下一页'));
      }

      function renderFact(sessionId, fact, index) {
        const key = sessionId + '\u0000' + fact.compactionId;
        const entry = state.summaries[key];
        const open = !!(entry && entry.open);
        const ratio = netRatio(fact);
        const netNegative = isNegative(fact.netTokens);
        const netText = displayTokens(fact.netTokens);
        const grossText = displayTokens(fact.grossTokens);
        const summaryText = displayTokens(fact.summaryTokens);
        return h('article', { className: 'strata-fact', key: fact.compactionId },
          h('div', { className: 'strata-fact-top' },
            h('span', { className: 'strata-fact-index' }, '压缩 #' + (index + 1)),
            h('span', { className: 'strata-fact-seq', title: '压缩覆盖的会话事件序号' }, '#' + fact.startSeq + '–' + fact.endSeq),
            h('span', { className: 'strata-fact-time', title: '完成时间（本地时区）' }, fmtLocalTime(fact.completedAt))),
          h('div', { className: 'strata-fact-main' },
            h('div', { className: 'strata-fact-net' },
              h('span', null, '净节省 tokens'),
              h('strong', { className: netNegative ? 'is-negative' : undefined, title: netNegative ? '摘要估算高于压缩前，净节省为负' : '摘要估算与压缩前估算之差' }, netText)),
            h('div', { className: 'strata-fact-ratio' },
              h('div', { className: 'strata-bar', 'aria-hidden': 'true' },
                h('i', {
                  className: netNegative ? 'is-negative' : undefined,
                  style: { width: (netNegative ? 100 : ratio.percent) + '%' },
                })),
              h('div', null,
                h('span', null, '净节省占压缩前'),
                h('strong', { className: ratio.negative ? 'is-negative' : (ratio.text === '—' ? 'is-neutral' : undefined) }, ratio.text)))),
          h('div', { className: 'strata-fact-flow' },
            h('span', null, '压缩前 ', h('b', null, grossText)),
            h('span', { className: 'arrow', 'aria-hidden': 'true' }, '→'),
            h('span', null, '摘要估算 ', h('b', null, summaryText)),
            h('span', null, '· 压缩前估算与摘要估算均为 tokens')),
          h('div', { className: 'strata-fact-actions' },
            h('button', {
              type: 'button', className: 'strata-summary-toggle',
              'aria-expanded': open ? 'true' : 'false',
              onClick: () => controller.toggleSummary(sessionId, fact.compactionId),
            }, open ? '收起当时摘要' : '查看当时摘要', icon('chevron', 13)),
            entry && entry.status === 'unavailable' && !open
              ? h('span', { style: { color: 'var(--s-faint)', fontSize: '10px' } }, '上次读取未成功') : null),
          open ? renderSummary(sessionId, fact) : null);
      }

      function renderDetail() {
        if (!selectedId) {
          return h('div', { className: 'strata-detail-empty' },
            icon('pulse', 22),
            h('strong', null, '选择一个会话查看压缩记录'),
            h('span', null, '每笔记录可按需展开当时的摘要正文。'));
        }
        const displayName = sessionDisplayName(selectedSession);
        const identityLabel = sessionIdentityLabel(selectedSession);
        const facts = state.facts.rows || [];
        const factsSlice = factsPageSlice();
        const factsError = state.facts.error;
        return h('div', { className: 'strata-detail-body' },
          h('div', { className: 'strata-detail-eyebrow' }, identityLabel ? '选中子代理 · 压缩记录' : '选中会话 · 压缩记录'),
          h('h2', { className: 'strata-detail-title' }, displayName),
          identityLabel
            ? h('div', { className: 'strata-detail-identity' }, identityLabel)
            : null,
          h('div', { className: 'strata-detail-idline' },
            h('span', { className: 'strata-detail-id' }, selectedId),
            h('button', { type: 'button', className: 'strata-copy', onClick: () => copySessionId(selectedId), title: '复制完整会话 ID' },
              icon('copy', 11), copied || '复制 ID')),
          selectedSession
            ? h('div', { className: 'strata-detail-metrics' },
              h('div', { className: 'strata-detail-metric is-accent' },
                h('span', null, '会话净节省合计'),
                h('strong', { className: isNegative(selectedSession.netSum) ? 'is-negative' : undefined, title: exactTitle(selectedSession.netSum) }, displayTokens(selectedSession.netSum))),
              h('div', { className: 'strata-detail-metric' },
                h('span', null, '压缩前估算合计'),
                h('strong', { title: exactTitle(selectedSession.grossSum) }, displayTokens(selectedSession.grossSum))),
              h('div', { className: 'strata-detail-metric' },
                h('span', null, '摘要估算合计'),
                h('strong', { title: exactTitle(selectedSession.summarySum) }, displayTokens(selectedSession.summarySum))))
            : h('div', { className: 'strata-alert' }, '该会话的来源名称未在当前已加载会话榜中，仍可在下方查看已读取的压缩记录。'),
          selectedSession
            ? h('div', { className: 'strata-detail-meta' },
              h('span', null, '已提交 ' + fmtCount(selectedSession.compressCount) + ' 次'),
              h('span', null, '最近完成 ' + fmtLocalTime(selectedSession.lastCompletedAt)),
              selectedSession.meterVersions && selectedSession.meterVersions.length > 1
                ? h('span', { className: 'strata-warn-pill' }, '混合口径，数值不可直接混比') : null)
            : null,
          h('div', { className: 'strata-facts-head' },
            h('strong', null, '逐笔压缩记录'),
            h('span', null, state.facts.loading && facts.length === 0 ? '正在读取…'
              : (facts.length > 0 ? '已加载 ' + facts.length + ' 条' : ''))),
          factsError
            ? alertRow('facts-error', '会话明细读取失败：' + factsError + (facts.length > 0 ? '。下方保留已加载记录。' : ''), () => controller.retryFacts(), 'is-danger')
            : null,
          facts.length === 0
            ? (state.facts.loading
              ? h('div', { className: 'strata-fact', role: 'status', 'aria-label': '正在读取会话明细' },
                h('div', { className: 'strata-skeleton' }, h('i'), h('i'), h('i')),
                h('div', { className: 'strata-empty-inline' }, '正在读取会话的压缩记录…'))
              : (!factsError ? h('div', { className: 'strata-empty-inline' }, '该会话暂无已提交的压缩统计记录。') : null))
            : h('div', null,
              factsSlice.rows.map((fact, i) => renderFact(selectedId, fact, factsSlice.offset + i)),
              renderFactsPager(factsSlice)),
          state.facts.nextCursor && factsSlice.page >= factsSlice.totalPages
            ? h('div', { className: 'strata-facts-more' },
              retryButton(state.facts.loading ? '正在加载…' : '加载更多明细', () => controller.loadMoreFacts(), state.facts.loading))
            : null);
      }

      const shell = [];

      if (state.availability === 'unavailable' && !page) {
        const info = state.unavailable || state.refreshError || { message: '统计库暂时不可用' };
        shell.push(renderCompressionSwitch(true));
        shell.push(renderSettingsEntry());
        shell.push(h('div', { key: 'stage', className: 'strata-stage is-error', role: 'alert' },
          h('div', { className: 'strata-stage-mark' }, icon('pulse', 23)),
          h('h2', null, '统计库暂不可用'),
          h('p', null, info.message || '统计库暂时不可用'),
          retryButton('重试读取', () => controller.retry(), false, true)));
      } else if (!ready) {
        const unavailable = state.availability === 'unavailable';
        const info = state.refreshError || state.unavailable;
        shell.push(renderCompressionSwitch(true));
        shell.push(renderSettingsEntry());
        shell.push(h('div', { key: 'stage', className: 'strata-stage', role: 'status', 'aria-live': 'polite' },
          h('div', { className: 'strata-stage-mark' }, unavailable ? icon('pulse', 23) : h('span', { className: 'strata-spinner', 'aria-hidden': 'true' })),
          h('h2', null, unavailable ? '暂时未能读取统计' : '尚无已统计结果，正在读取会话'),
          h('p', null, info && info.message ? info.message : formatCoverage(null, progress, state.availability)),
          unavailable
            ? retryButton('重试读取', () => controller.retry(), false, true)
            : (state.availability === 'initializing'
              ? retryButton('刷新统计', () => controller.retry(), false, true)
              : null)));
      } else {
        const mixed = Array.isArray(page.meterVersions) && page.meterVersions.length > 1;
        const readModeLabel = '进入时读取一次 · 可手动刷新';
        shell.push(h('header', { key: 'hero', className: 'strata-hero' },
          h('div', { className: 'strata-hero-main' },
            h('div', { className: 'strata-eyebrow' }, 'dsh-context-strata · 压缩统计 · 全局累计'),
            h('div', { className: 'strata-hero-number', title: typeof rollup.netSum === 'number' && Number.isFinite(rollup.netSum) ? '所有已提交压缩的净节省估算合计（tokens）· 精确值 ' + fmtExactTokens(rollup.netSum) + ' tokens' : '所有已提交压缩的净节省估算合计（tokens）' },
              displayTokens(rollup.netSum), h('small', null, 'tokens')),
            h('div', { className: 'strata-hero-caption' }, '累计净节省估算 · 压缩摘要相对原文的 token 差值'),
            h('div', { className: 'strata-hero-facts' },
              h('div', { className: 'strata-hero-fact' }, h('span', null, '压缩前估算合计'), h('strong', { title: exactTitle(rollup.grossSum) }, displayTokens(rollup.grossSum))),
              h('div', { className: 'strata-hero-fact' }, h('span', null, '摘要估算合计'), h('strong', { title: exactTitle(rollup.summarySum) }, displayTokens(rollup.summarySum))),
              h('div', { className: 'strata-hero-fact' }, h('span', null, '已提交压缩'), h('strong', null, fmtCount(rollup.compressCount) + ' 次')),
              h('div', { className: 'strata-hero-fact' }, h('span', null, '最近完成'), h('strong', { title: fmtTime(rollup.lastCompletedAt) }, fmtLocalTime(rollup.lastCompletedAt))))),
          h('div', { className: 'strata-hero-side' },
            h('div', { className: 'strata-hero-updated' }, '更新至：' + fmtTime(page.observedAt)),
            state.checking ? h('div', { className: 'strata-hero-updated', role: 'status' }, '正在更新…') : null,
            h('div', { className: 'strata-hero-actions' },
              h('span', { className: 'strata-live', title: '进入本页时读取一次已提交统计；点「刷新」重新读取' },
                readModeLabel),
              h('button', {
                type: 'button', className: 'strata-refresh', disabled: !!state.checking,
                onClick: () => controller.retry(), title: '立即重新读取已提交统计',
              }, h('svg', {
                className: state.checking ? 'spin' : undefined, width: 13, height: 13, viewBox: '0 0 24 24',
                fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
              }, h('path', { d: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7' })), '刷新')), renderSettingsEntry(true), renderCompressionSwitch(false))));
        shell.push(h('div', { key: 'scope', className: 'strata-scope' },
          h('span', { className: 'strata-scope-dot', 'aria-hidden': 'true' }),
          h('div', { className: 'strata-scope-text' },
            formatCoverage(rollup, progress, 'ready'),
            mixed ? h('span', { className: 'strata-warn-pill', title: '统计中同时存在不同计量版本，数字不可直接混比' }, '混合口径，数值不可直接混比') : null)));
        if (state.availability === 'unavailable') {
          const info = state.unavailable || { message: '原因未知' };
          shell.push(alertRow('unavailable', '统计库暂不可用：' + (info.message || '原因未知') + '。下方是上次成功读取的旧数据。', () => controller.retry(), 'is-danger'));
        } else if (state.availability === 'initializing') {
          shell.push(alertRow('initializing', '统计库正在重新建立索引；下方暂为上次成功读取的旧数据。', null, 'is-warn'));
        }
        if (state.refreshError) {
          shell.push(alertRow('refresh-error', '刷新失败：' + state.refreshError.message, () => controller.retry(), 'is-danger'));
        }

        const maxAbsNet = sessions.reduce((max, item) => {
          const value = item && typeof item.netSum === 'number' && Number.isFinite(item.netSum) ? Math.abs(item.netSum) : 0;
          return Math.max(max, value);
        }, 0);
        const sessionList = [];
        if (state.sessionsError) {
          sessionList.push(alertRow('sessions-error', '会话榜读取失败：' + state.sessionsError, () => controller.retrySessions(), 'is-danger'));
        }
        if (sessions.length === 0) {
          sessionList.push(h('div', { key: 'sessions-empty', className: 'strata-board-empty', role: state.sessionsLoading ? 'status' : undefined },
            state.sessionsLoading ? '正在读取会话榜…' : '暂无已提交的会话统计'));
        } else {
          sessionList.push(h('div', { key: 'sessions', className: 'strata-session-list' },
            sessions.map((session, index) => {
              const selected = session.sessionId === selectedId;
              const title = sessionDisplayName(session);
              const identityLabel = sessionIdentityLabel(session);
              const idShort = shortSessionId(session.sessionId);
              const hasRealName = typeof session.name === 'string' && session.name.trim().length > 0;
              const barWidth = maxAbsNet > 0 && typeof session.netSum === 'number' && Number.isFinite(session.netSum)
                ? Math.max(4, Math.round(Math.abs(session.netSum) / maxAbsNet * 100)) : 0;
              const row = h('div', {
                key: session.sessionId, role: 'button', tabIndex: 0,
                className: 'strata-session-row' + (selected ? ' is-selected' : ''),
                'aria-pressed': selected ? 'true' : 'false',
                'aria-label': title + (identityLabel ? '，' + identityLabel : '') + '，会话 ' + session.sessionId + '，净节省 ' + displayTokens(session.netSum) + ' tokens，' + fmtCount(session.compressCount) + ' 次压缩',
                title: title + (identityLabel ? '\n' + identityLabel : '') + '\n' + session.sessionId,
                onClick: () => controller.selectSession(session.sessionId),
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    if (typeof event.preventDefault === 'function') event.preventDefault();
                    controller.selectSession(session.sessionId);
                  }
                },
              },
              h('span', { className: 'strata-rank' }, String(index + 1).padStart(2, '0')),
              h('div', { className: 'strata-session-ident' },
                h('span', { className: 'strata-session-name' }, title),
                identityLabel
                  ? h('span', { className: 'strata-session-identity' }, identityLabel)
                  : null,
                hasRealName ? h('span', { className: 'strata-session-id' }, '#' + idShort) : null),
              h('div', { className: 'strata-session-net' },
                h('span', null, '净节省'),
                h('strong', { className: isNegative(session.netSum) ? 'is-negative' : undefined }, displayTokens(session.netSum)),
                h('span', { className: 'strata-session-meter', 'aria-hidden': 'true' }, h('i', { style: { width: barWidth + '%' } }))),
              h('div', { className: 'strata-session-count' }, fmtCount(session.compressCount) + ' 次'));
              if (!selected) return row;
              return h('div', { key: session.sessionId, className: 'strata-session-wrap' },
                row,
                h('div', { className: 'strata-inline-detail' }, renderDetail()));
            })));
        }

        const board = h('section', { key: 'board', className: 'strata-board', 'aria-label': '会话榜' },
          h('div', { className: 'strata-board-head' },
            h('div', null,
              h('h2', { className: 'strata-section-title' }, '会话榜'),
              h('div', { className: 'strata-section-hint' }, state.sessionsLoading && sessions.length > 0 ? '正在更新…' : '按所选口径排序 · 点选查看逐笔记录')),
            h('div', { className: 'strata-sorts', role: 'group', 'aria-label': '会话榜排序' },
              Object.keys(SORT_LABEL).map((sort) => h('button', {
                key: sort, type: 'button', className: 'strata-sort' + (state.sort === sort ? ' is-active' : ''),
                'aria-pressed': state.sort === sort ? 'true' : 'false',
                onClick: () => controller.setSort(sort),
              }, SORT_LABEL[sort])))),
          sessionList,
          state.nextSessionsCursor
            ? h('div', { className: 'strata-board-more' },
              retryButton(state.sessionsLoading ? '正在加载…' : '加载更多会话', () => controller.loadMoreSessions(), state.sessionsLoading))
            : null);

        const detail = h('aside', { key: 'detail', className: 'strata-detail', 'aria-label': '选中会话详情', ref: detailRef },
          selectedId ? renderDetail() : renderDetail());

        shell.push(h('div', { key: 'workspace', className: 'strata-workspace' }, board, detail));

        let maxTrend = 0;
        for (const day of trendDays) {
          const value = typeof day.netSum === 'number' && Number.isFinite(day.netSum) ? Math.abs(day.netSum) : 0;
          if (value > maxTrend) maxTrend = value;
        }
        const trendRows = trendDays.map((day) => h('div', { key: day.day, className: 'strata-trend-row' },
          h('span', { className: 'strata-trend-day' }, day.day),
          h('div', { className: 'strata-trend-bar', 'aria-hidden': 'true' },
            h('i', { style: { width: (maxTrend > 0 && typeof day.netSum === 'number' && Number.isFinite(day.netSum) ? Math.max(4, Math.round(Math.abs(day.netSum) / maxTrend * 100)) : 0) + '%' } })),
          h('div', { className: 'strata-trend-stats' },
            h('span', null, fmtCount(day.count) + ' 次'),
            h('b', null, '净节省 ' + displayTokens(day.netSum)),
            h('span', null, '压缩前 ' + displayTokens(day.grossSum) + ' · 摘要 ' + displayTokens(day.summarySum)),
            day.meterVersions.length > 1 ? h('span', { className: 'strata-warn-pill' }, '混合口径') : null)));
        const trendBody = [];
        if (state.trend.error) {
          trendBody.push(alertRow('trend-error', '趋势读取失败：' + state.trend.error, () => controller.retryTrend(), 'is-danger'));
        }
        if (trendRows.length === 0) {
          trendBody.push(h('div', { key: 'trend-empty', className: 'strata-empty-inline', role: state.trend.loading ? 'status' : undefined },
            state.trend.loading ? '正在读取趋势…' : '暂无已提交的压缩事实'));
        } else {
          trendBody.push(h('div', { key: 'trend-rows' }, trendRows));
        }
        trendBody.push(h('div', { key: 'trend-foot', className: 'strata-trend-foot' },
          h('span', { style: { color: 'var(--s-faint)', fontSize: '10px' } },
            '按完成日（UTC）汇总当前已加载的已提交事实，不代表全部历史趋势。'),
          state.trend.nextCursor
            ? retryButton(state.trend.loading ? '正在加载…' : '加载更多趋势', () => controller.loadMoreTrend(), state.trend.loading)
            : null));
        shell.push(h('details', { key: 'trend', className: 'strata-trend' },
          h('summary', null,
            h('span', { className: 'title' }, '最近压缩趋势'),
            h('span', { className: 'hint' }, '按完成日汇总已加载事实'),
            h('span', { className: 'badge' }, state.trend.loading && trendDays.length === 0 ? '读取中…' : trendDays.length + ' 天')),
          h('div', { className: 'strata-trend-body' }, trendBody)));

      }

      return h('div', { className: 'strata-stats-root' },
        h('div', { className: 'strata-stats-shell' },
          sessionMode ? (controller ? renderSessionShell() : h('div', { className: 'strata-empty-inline', role: 'status' }, '正在定位当前会话…')) : (subView === 'settings' ? renderSettingsView() : shell)));
    }

    function StrataGlobalView(props) {
      return StrataStatsImpl(props, 'global');
    }

    function StrataSessionView(props) {
      return StrataStatsImpl(props, 'session');
    }

    function StrataPanelIcon(props) {
      const size = props && typeof props.size === 'number' && props.size > 0 ? props.size : 20;
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
        h('path', { d: 'M12 3l9 5-9 5-9-5 9-5z' }),
        h('path', { d: 'M3 13.5l9 5 9-5' }),
        h('path', { d: 'M3 18.5l9 5 9-5' }));
    }

    const plugin = {
      inject: ['slots'],
      apply(ctx) {
        let layoutService = null;
        ctx.inject(['layout'], (scope) => {
          if (scope && scope.layout) layoutService = scope.layout;
        });
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'strata-compression',
          order: 25,
          label: () => '压缩统计',
          inject: () => ({ strataSlots: ctx.slots, strataLayout: layoutService }),
        }, StrataSessionView));
        // 全局页与侧栏入口各走独立注入门：任一槽注册失败只停用本门，不连带另一页（宿主先例同形）。
        const disposeMainGate = ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'dsh-context-strata',
        }, StrataGlobalView));
        const disposePanelGate = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'dsh-context-strata',
          order: 25,
          label: () => '上下文压缩',
        }, StrataPanelIcon));
        ctx.effect(() => () => {
          try {
            if (layoutService && layoutService.panelInfo && typeof layoutService.panelInfo.getSnapshot === 'function'
              && layoutService.panelInfo.getSnapshot().activePanelId === 'dsh-context-strata') {
              layoutService.selectPanel(null);
            }
          } catch { /* 面板已不在时无需切换 */ }
          if (typeof disposePanelGate === 'function') disposePanelGate();
          if (typeof disposeMainGate === 'function') disposeMainGate();
        });
      },
    };

    // 只给测试直接驱动纯函数/控制器；宿主只读取 inject/apply。
    plugin.__strataTest = {
      createStatsTransport,
      createStatsController,
      fmtTokens,
      fmtTime,
      formatCoverage,
      meterVersionNote,
      groupFactsByDay,
      initialStatsState,
      displayTokens,
      fmtLocalTime,
      netRatio,
      fmtExactTokens,
    };
    return plugin;
  },
});

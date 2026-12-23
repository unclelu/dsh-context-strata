// 全局压缩统计页签 · 传输与状态机层（路由常量归此层；同步 require 格式化层）。
window.__ModuleLoader__.load({
  id: 'dsh-context-strata',
  chunk: 'client.controller.js',
  deps: ['./client.format.js'],
  factory(require) {
    const { SORT_LABEL } = require('./client.format.js');

    const STATS_ROUTE_PATH = '/api/context-strata/stats';
    const SETTINGS_ROUTE_PATH = '/api/context-strata/settings';
    const MAINTENANCE_ROUTE_PATH = '/api/context-strata/maintenance';
    const CONTRACT_VERSION = 1;
    const PAGE_LIMIT = 50;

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

      // 数据库维护写面：请求体只带契约版本；404（宿主未注册维护路由）统一映射不支持码，
      // 其余错误保留宿主错误码与可重试标志；结果逐字段校验（freedBytes 为空间差、可为负）。
      async function runMaintenance(options) {
        const fetcher = resolveFetch(scope);
        if (!fetcher) throw statsError('统计读取通道不可用', 'transport-unavailable');
        let url;
        try { url = resolveUrl(scope, MAINTENANCE_ROUTE_PATH); }
        catch { throw statsError('维护路由地址无法解析', 'bad-url'); }
        const signal = options && options.signal;
        let response;
        try {
          response = await fetcher(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ contractVersion: CONTRACT_VERSION }),
            signal,
          });
        } catch (err) {
          if (isAbort(err)) throw err;
          throw statsError('维护服务暂时无法连接', 'network', true);
        }
        if (!response || typeof response.json !== 'function') {
          throw statsError('维护响应格式异常', 'bad-response');
        }
        let payload;
        try { payload = await response.json(); }
        catch {
          if (response.status === 404) throw statsError('当前宿主不支持数据库维护，请升级宿主后重试。', 'maintenance-unsupported', false);
          if (!response.ok) throw statsError('维护失败（HTTP ' + response.status + '）', 'http-' + response.status, true);
          throw statsError('维护响应格式异常', 'bad-response');
        }
        if (response.status === 404) {
          throw statsError('当前宿主不支持数据库维护，请升级宿主后重试。', 'maintenance-unsupported', false);
        }
        if (!response.ok || (payload && payload.status === 'error')) {
          const detail = payload && payload.error;
          throw statsError(
            detail && typeof detail.message === 'string' && detail.message.length > 0
              ? detail.message
              : '维护失败（HTTP ' + response.status + '）',
            detail && detail.code,
            detail && typeof detail.retryable === 'boolean' ? detail.retryable : true,
          );
        }
        function nonNeg(value) {
          return typeof value === 'number' && Number.isFinite(value) && value >= 0;
        }
        if (!payload || payload.contractVersion !== CONTRACT_VERSION || payload.status !== 'ok'
          || !['done', 'skipped-clean'].includes(payload.vacuum)
          || !['merged', 'busy', 'failed'].includes(payload.checkpoint)
          || !['done', 'failed'].includes(payload.optimize)
          || !nonNeg(payload.beforeBytes) || !nonNeg(payload.afterBytes)
          || typeof payload.freedBytes !== 'number' || !Number.isFinite(payload.freedBytes)
          || !nonNeg(payload.freedPages) || !nonNeg(payload.durationMs)) {
          throw statsError('维护响应格式异常', 'bad-response');
        }
        return {
          vacuum: payload.vacuum, checkpoint: payload.checkpoint, optimize: payload.optimize,
          beforeBytes: payload.beforeBytes, afterBytes: payload.afterBytes,
          freedBytes: payload.freedBytes, freedPages: payload.freedPages, durationMs: payload.durationMs,
        };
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
        runMaintenance,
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
        maintenance: undefined,
        maintenancePending: false,
        maintenanceResult: null,
        maintenanceError: null,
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
      let maintenanceCtrl = null;
      let maintenanceSeq = 0;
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
        if (!state.maintenancePending && payload && maintenanceSnapshotValid(payload.maintenance)) {
          patch.maintenance = payload.maintenance;
        }
        return patch;
      }

      // 维护状态快照只认三项计数齐全且 pageCount 为正（0 侧表示未知，不落定、保未知）；
      // 上次维护组整组校验：null 或三数齐全（freedBytes 为空间差、可负）。
      function maintenanceSnapshotValid(value) {
        if (!value || typeof value !== 'object') return false;
        function nonNeg(n) { return typeof n === 'number' && Number.isFinite(n) && n >= 0; }
        if (!nonNeg(value.dbBytes) || !nonNeg(value.freelistPages)
          || typeof value.pageCount !== 'number' || !Number.isFinite(value.pageCount) || value.pageCount <= 0) {
          return false;
        }
        const last = value.lastMaintenance;
        if (last === null) return true;
        return !!last && typeof last === 'object'
          && nonNeg(last.at)
          && typeof last.freedBytes === 'number' && Number.isFinite(last.freedBytes)
          && nonNeg(last.durationMs);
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
        maintenanceSeq += 1;
        pageInflight = false;
        abort(pageCtrl); pageCtrl = null;
        abort(listCtrl); listCtrl = null;
        abort(trendCtrl); trendCtrl = null;
        abort(factsCtrl); factsCtrl = null;
        abort(compressionCtrl); compressionCtrl = null;
        abort(heroCtrl); heroCtrl = null;
        abort(growthCtrl); growthCtrl = null;
        abort(maintenanceCtrl); maintenanceCtrl = null;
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

      async function runMaintenance() {
        if (!active || state.maintenancePending) return;
        if (!transport || typeof transport.runMaintenance !== 'function') return;
        const seq = ++maintenanceSeq;
        const ctrl = new AbortController();
        maintenanceCtrl = ctrl;
        // 不乐观更新：先进入 pending；成功以回执合成状态行快照并递增 epoch
        // （在途旧读整单失效，不盖回刚落定的新快照），失败保留原快照与状态行。
        emit({ maintenancePending: true, maintenanceResult: null, maintenanceError: null });
        let result;
        try {
          result = await transport.runMaintenance({ signal: ctrl.signal });
        } catch (err) {
          if (isAbort(err)) {
            if (active && seq === maintenanceSeq) {
              maintenanceCtrl = null;
              emit({ maintenancePending: false });
            }
            return;
          }
          if (!active || seq !== maintenanceSeq) return;
          maintenanceCtrl = null;
          emit({ maintenancePending: false, maintenanceResult: null, maintenanceError: errorInfo(err) });
          return;
        }
        if (!active || seq !== maintenanceSeq) return;
        maintenanceCtrl = null;
        function nonNeg(n) { return typeof n === 'number' && Number.isFinite(n) && n >= 0; }
        const valid = !!result && ['done', 'skipped-clean'].includes(result.vacuum)
          && nonNeg(result.afterBytes)
          && typeof result.freedBytes === 'number' && Number.isFinite(result.freedBytes)
          && nonNeg(result.durationMs);
        if (!valid) {
          emit({ maintenancePending: false, maintenanceResult: null, maintenanceError: errorInfo(new Error('维护响应格式异常')) });
          return;
        }
        settingsEpoch += 1;
        const previous = state.maintenance;
        emit({
          maintenancePending: false,
          maintenanceResult: result,
          maintenanceError: null,
          maintenance: {
            dbBytes: result.afterBytes,
            freelistPages: 0,
            pageCount: previous && typeof previous.pageCount === 'number' && previous.pageCount > 0 ? previous.pageCount : 1,
            lastMaintenance: { at: Date.now(), freedBytes: result.freedBytes, durationMs: result.durationMs },
          },
        });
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
        runMaintenance,
        getState() { return state; },
      };
    }
    return { createStatsTransport, createStatsController, initialStatsState };
  },
});

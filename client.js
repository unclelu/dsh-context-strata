// 只读压缩视图页签（纯 JS，零构建）：正文唯一数据源是插件自有的按需读取路由
// POST /api/context-strata/view（先等宿主侧单飞 heal，再返回完整 CompressionView v1）。
// 宿主投影 'context-strata:blocks' 只作失效信号，不再充当正文/补齐状态来源。
// 全文件零派生：不排序、不求和、不回退数字，只做展示格式化（token 紧凑单位 k/m/b）
// 与本地展开态。请求不轮询：失败/待补齐显示明确状态与手动「重试」。
window.__ModuleLoader__.load({
  id: 'dsh-context-strata',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const VIEW_KEY = 'context-strata:blocks';
    const VIEW_ROUTE_PATH = '/api/context-strata/view';
    const DEBOUNCE_MS = 120;
    const PENDING_MESSAGE = '摘要尚未补齐，请重试';
    const READ_ERROR_MESSAGE = '压缩视图读取失败，请重试';

    function viewError(message, code) {
      const err = new Error(message);
      err.name = 'ViewReadError';
      if (code !== undefined) err.code = code;
      return err;
    }

    // 同源 POST 读取。优先宿主页面传输（rc.4 页面插件约定），否则标准 fetch；
    // 每次调用时解析，测试可注入传输与文档基址。返回 {status:'ready',view} 或
    // {status:'pending'}；HTTP 非 2xx / 业务 error / 格式异常均抛错给 UI。
    function createHttpFetcher(env) {
      return function requestCompressionView(sessionId, options) {
        const scope = env || (typeof globalThis !== 'undefined' ? globalThis : {});
        const doc = scope.document || (typeof document !== 'undefined' ? document : undefined);
        const base = doc && typeof doc.baseURI === 'string' && doc.baseURI ? doc.baseURI : 'http://localhost/';
        let url;
        try {
          url = new URL(VIEW_ROUTE_PATH, base).toString();
        } catch {
          return Promise.reject(viewError(READ_ERROR_MESSAGE));
        }
        const transport = scope.__DSH_TRANSPORT__;
        const fetcher = transport && typeof transport.fetch === 'function'
          ? transport.fetch.bind(transport)
          : (typeof scope.fetch === 'function' ? scope.fetch.bind(scope) : null);
        if (!fetcher) return Promise.reject(viewError(READ_ERROR_MESSAGE));
        const signal = options && options.signal;
        let responsePromise;
        try {
          responsePromise = Promise.resolve(fetcher(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
            signal: signal,
          }));
        } catch (err) {
          if (err && err.name === 'AbortError') return Promise.reject(err);
          return Promise.reject(viewError(READ_ERROR_MESSAGE));
        }
        return responsePromise.then(async (response) => {
          if (!response || typeof response.json !== 'function') throw viewError('压缩视图响应格式异常');
          let payload;
          try {
            payload = await response.json();
          } catch {
            if (response.ok) throw viewError('压缩视图响应格式异常');
            payload = undefined;
          }
          if (!response.ok || (payload && payload.status === 'error')) {
            const detail = payload && payload.error;
            const message = detail && typeof detail.message === 'string' && detail.message.length > 0
              ? detail.message
              : READ_ERROR_MESSAGE;
            const error = viewError(message, detail && detail.code);
            if (detail && typeof detail.retryable === 'boolean') error.retryable = detail.retryable;
            throw error;
          }
          if (payload && payload.status === 'pending') return { status: 'pending' };
          if (payload && payload.status === 'ready' && payload.view && typeof payload.view === 'object') {
            // 完整契约下 ready 不应带残缺原文；防御性降级为 pending，不显示半视图。
            if (payload.view.textsPending === true) return { status: 'pending' };
            return { status: 'ready', view: payload.view };
          }
          throw viewError('压缩视图响应格式异常');
        }).catch((err) => {
          if (err && err.name === 'AbortError') throw err;
          if (err && err.name === 'ViewReadError') throw err;
          throw viewError(READ_ERROR_MESSAGE);
        });
      };
    }

    /**
     * 页签读取控制器（与 React 解耦便于生命周期推理）：
     * - start 开/切会话：清 timer、abort 旧请求、递增代次、清旧视图并立刻读取；
     * - invalidate：投影帧只作失效信号，120ms 去抖；在途只标 dirty，不并发；
     * - 完成时仅当前代次可写状态；dirty 在成功响应后补一次合并读取；
     * - pending/error 不自动轮询，retry 才再请求；stop 清理 timer/abort/代次。
     */
    function createViewLoader(fetchView, onState, options) {
      const scheduleTimeout = (options && options.setTimeout)
        || ((fn, ms) => setTimeout(fn, ms));
      const cancelTimeout = (options && options.clearTimeout)
        || ((handle) => clearTimeout(handle));
      const debounceMs = options && typeof options.debounceMs === 'number'
        ? options.debounceMs
        : DEBOUNCE_MS;
      let active = false;
      let generation = 0;
      let inflight = false;
      let dirty = false;
      let timer = null;
      let controller = null;
      let sessionId = null;
      let state = { status: 'loading', sessionId: null };

      function emit(next) {
        state = next;
        onState(next);
      }
      function clearTimer() {
        if (timer !== null) {
          cancelTimeout(timer);
          timer = null;
        }
      }
      function abortInFlight() {
        if (controller) {
          try { controller.abort(); } catch { /* 已结束或已释放 */ }
        }
        controller = null;
        inflight = false;
      }
      function isCurrent(gen, sid) {
        return active && gen === generation && sid === sessionId;
      }
      function schedule(delay) {
        if (!active || timer !== null || inflight) return;
        timer = scheduleTimeout(() => {
          timer = null;
          if (active && !inflight) fetchNow();
        }, delay);
      }

      function fetchNow() {
        if (!active || inflight) return;
        clearTimer();
        const sid = sessionId;
        const gen = ++generation;
        dirty = false;
        inflight = true;
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        controller = ac;
        const hasView = state && state.sessionId === sid
          && state.view && typeof state.view === 'object';
        if (hasView) {
          emit({ status: 'refreshing', sessionId: sid, view: state.view });
        } else if (!(state && state.sessionId === sid && state.status === 'loading')) {
          emit({ status: 'loading', sessionId: sid });
        }
        let promise;
        try {
          promise = Promise.resolve(fetchView(sid, ac ? { signal: ac.signal } : undefined));
        } catch (err) {
          promise = Promise.reject(err);
        }
        promise.then((result) => {
          if (!isCurrent(gen, sid) || controller !== ac) return;
          controller = null;
          inflight = false;
          if (result && result.status === 'ready' && result.view && typeof result.view === 'object') {
            emit({ status: 'ready', sessionId: sid, view: result.view });
            if (dirty && active) {
              dirty = false;
              schedule(debounceMs);
            }
          } else if (result && result.status === 'pending') {
            dirty = false;
            emit({ status: 'pending', sessionId: sid, message: PENDING_MESSAGE });
          } else {
            dirty = false;
            emit({ status: 'error', sessionId: sid, message: '压缩视图响应格式异常' });
          }
        }, (err) => {
          if (!isCurrent(gen, sid) || controller !== ac) return;
          controller = null;
          inflight = false;
          dirty = false;
          if (err && err.name === 'AbortError') return;
          const message = err && typeof err.message === 'string' && err.message.length > 0
            ? err.message
            : READ_ERROR_MESSAGE;
          emit({ status: 'error', sessionId: sid, message });
        });
      }

      return {
        start(sid) {
          active = true;
          clearTimer();
          abortInFlight();
          generation += 1;
          dirty = false;
          sessionId = sid;
          emit({ status: 'loading', sessionId: sid });
          fetchNow();
        },
        stop() {
          active = false;
          clearTimer();
          generation += 1;
          dirty = false;
          abortInFlight();
        },
        invalidate() {
          if (!active) return;
          if (inflight || timer !== null) {
            dirty = true;
            return;
          }
          schedule(debounceMs);
        },
        retry() {
          if (!active) return;
          clearTimer();
          if (inflight) {
            dirty = true;
            return;
          }
          fetchNow();
        },
      };
    }

    const KIND_LABEL = {
      user: '用户',
      developer: '系统',
      assistant: '助手',
      checkpoint: '检查点摘要',
      standing: '常驻块',
      unknown: '其他',
    };
    const STATUS_LABEL = {
      candidate: '可压缩',
      protected: '受保护',
      retired: '已退休',
      standing: '常驻',
    };
    const STATUS_BG = {
      candidate: 'rgba(34,197,94,0.16)',
      standing: 'rgba(59,130,246,0.16)',
      protected: 'rgba(128,128,128,0.16)',
      retired: 'rgba(245,158,11,0.20)',
    };
    const TX_KIND_LABEL = {
      compress: '压缩',
      retire: '退休',
      rewrite: '改写',
      restore: '恢复',
    };
    const ORIGIN_LABEL = { plugin: '插件', native: '宿主原生' };

    const BORDER = '1px solid rgba(128,128,128,0.28)';
    const TABULAR = { fontVariantNumeric: 'tabular-nums' };

    // token 紧凑格式化（纯展示）：千以内原样，千/百万/十亿用 k/m/b 一位小数。
    function fmtTok(n) {
      if (n === null || n === undefined) return '—';
      const abs = Math.abs(n);
      if (abs < 1000) return String(n);
      const units = [[1e9, 'b'], [1e6, 'm'], [1e3, 'k']];
      for (let i = 0; i < units.length; i++) {
        if (abs >= units[i][0]) {
          let idx = i;
          let r = Math.round((n / units[idx][0]) * 10) / 10;
          if (Math.abs(r) >= 1000 && idx > 0) {
            idx -= 1;
            r = Math.round((n / units[idx][0]) * 10) / 10;
          }
          return (Number.isInteger(r) ? String(r) : r.toFixed(1)) + units[idx][1];
        }
      }
      return String(n);
    }

    function txNullNote(tx) {
      if (tx.checkpointBlockId === null || tx.checkpointBlockId === undefined) {
        return '已恢复（不计入）';
      }
      // 页签只渲染完整 ready 视图；此处的空摘要不再是「在途补齐」，而是不可用。
      if (tx.summaryText === null || tx.summaryText === undefined) return '摘要不可用';
      return '数字不齐';
    }

    function toggleIn(set, key) {
      const next = new Set(set);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    }

    function chip(text, tinted) {
      return h('span', {
        style: {
          fontSize: 12, padding: '2px 9px', borderRadius: 999,
          border: BORDER,
          background: tinted ? 'rgba(59,130,246,0.12)' : 'rgba(128,128,128,0.10)',
        },
      }, text);
    }

    function summaryPanel(text) {
      return h('pre', {
        style: {
          background: 'rgba(128,128,128,0.07)', border: BORDER, borderRadius: 8,
          padding: '12px 14px', margin: 0, fontSize: 13, lineHeight: 1.75,
          fontFamily: 'inherit', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          maxHeight: 208, overflowY: 'auto',
        },
      }, text);
    }

    function statCard(label, valueText, title, note, unitText) {
      return h('div', {
        style: { border: BORDER, borderRadius: 12, padding: '16px 18px', background: 'rgba(128,128,128,0.05)' },
      },
        h('div', { style: { fontSize: 12, opacity: 0.65, letterSpacing: '0.04em', marginBottom: 6 } }, label),
        h('div', Object.assign({ title: title, style: Object.assign({ fontSize: 26, fontWeight: 650, lineHeight: 1.15 }, TABULAR) },
          valueText === null ? {} : {}),
          valueText,
          unitText ? h('span', { style: { fontSize: 13, fontWeight: 400, opacity: 0.6, marginLeft: 4 } }, unitText) : null),
        note ? h('div', { style: { fontSize: 12, opacity: 0.7, marginTop: 6, lineHeight: 1.5 } }, note) : null);
    }

    function statusPanel(title, message, onRetry) {
      return h('div', { style: { padding: '20px 24px 28px', width: '100%', minWidth: 0, maxWidth: 880, margin: '0 auto', boxSizing: 'border-box' } },
        h('div', { style: { border: BORDER, borderRadius: 12, padding: '18px 20px', background: 'rgba(128,128,128,0.05)' } },
          h('div', { style: { fontSize: 15, fontWeight: 650, marginBottom: 8 } }, title),
          h('div', { style: { fontSize: 13, opacity: 0.8, lineHeight: 1.6 } }, message),
          onRetry
            ? h('button', {
                type: 'button',
                onClick: onRetry,
                style: { marginTop: 14, fontSize: 13, padding: '6px 16px', borderRadius: 999, border: BORDER, background: 'rgba(128,128,128,0.08)', color: 'inherit', cursor: 'pointer' },
              }, '重试')
            : null));
    }

    function StrataCompressionView(props) {
      // 投影值只作失效信号：不再作为正文渲染，也不因它保留旧「补齐中」帧。
      const hint = props.useProjection(VIEW_KEY);
      const [requestState, setRequestState] = React.useState(() => ({ status: 'loading', sessionId: props.sessionId }));
      const loaderRef = React.useRef(null);
      if (loaderRef.current === null) {
        loaderRef.current = createViewLoader(createHttpFetcher(), (next) => setRequestState(next));
      }
      const [collapsedTxs, setCollapsedTxs] = React.useState(() => new Set());
      const [openBlocks, setOpenBlocks] = React.useState(() => new Set());
      const [blocksOpen, setBlocksOpen] = React.useState(false);
      const rootRef = React.useRef(null);
      const initedFor = React.useRef(null);
      const hintRef = React.useRef({ sessionId: props.sessionId, hint: hint });
      const prevSessionRef = React.useRef(props.sessionId);
      if (prevSessionRef.current !== props.sessionId) {
        // 切会话：本会话的一次性初始化作废（render 期 prev-props 模式）
        prevSessionRef.current = props.sessionId;
        initedFor.current = null;
      }

      // 打开页签 / 切会话：立刻加载新会话的完整视图；旧请求中止且其响应作废。
      React.useEffect(() => {
        const loader = loaderRef.current;
        loader.start(props.sessionId);
        return () => { loader.stop(); };
      }, [props.sessionId]);

      // 新投影帧只触发失效重读（去抖、在途合并）；切会话后的首个 hint 只作基线。
      React.useEffect(() => {
        if (hintRef.current.sessionId !== props.sessionId) {
          hintRef.current = { sessionId: props.sessionId, hint: hint };
          return;
        }
        if (hintRef.current.hint === hint) return;
        hintRef.current = { sessionId: props.sessionId, hint: hint };
        loaderRef.current.invalidate();
      }, [props.sessionId, hint]);

      // 同一渲染帧内 props 已切、会话 effect 尚未跑时也必须隐藏上一会话的正文。
      const current = requestState && requestState.sessionId === props.sessionId
        ? requestState
        : { status: 'loading', sessionId: props.sessionId };
      const view = current.view && (current.status === 'ready' || current.status === 'refreshing')
        ? current.view
        : undefined;

      // 默认视图（用户真机指令）：仅最新一笔展开、其余收起，挂载落在首屏。
      // 一次性初始化（initedFor 按 sessionId 只跑一次），用户手动展开/收起后
      // 不再被后续视图帧覆盖。
      React.useEffect(() => {
        if (view === undefined || view === null) return;
        if (initedFor.current === props.sessionId) return;
        initedFor.current = props.sessionId;
        const txs = view.transactions || [];
        setCollapsedTxs(new Set(txs.map((tx) => tx.compactionId).slice(1)));
        setOpenBlocks(new Set());
        setBlocksOpen(false);
      }, [props.sessionId, view]);

      // 打开页签默认显示第一屏：把最近可滚动祖先（及根自身）滚回顶部。
      React.useLayoutEffect(() => {
        if (view === undefined || view === null) return;
        if (initedFor.current === props.sessionId) return;
        let el = rootRef.current;
        while (el) {
          const oy = getComputedStyle(el).overflowY;
          if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && el.scrollHeight > el.clientHeight) {
            el.scrollTop = 0;
            break;
          }
          el = el.parentElement;
        }
        if (rootRef.current) rootRef.current.scrollTop = 0;
      }, [props.sessionId, view]);

      if (current.status === 'loading') {
        return h('div', { style: { padding: 16, opacity: 0.7 } }, '压缩视图加载中…');
      }
      if (current.status === 'pending') {
        return statusPanel('压缩摘要尚未补齐', current.message || PENDING_MESSAGE, () => loaderRef.current.retry());
      }
      if (current.status === 'error') {
        return statusPanel('压缩视图暂时无法显示', current.message || READ_ERROR_MESSAGE, () => loaderRef.current.retry());
      }
      if (view === undefined || view === null) {
        return h('div', { style: { padding: 16, opacity: 0.7 } }, '压缩视图加载中…');
      }

      const { totals, counts, blocks, transactions } = view;

      const children = [];

      if (current.status === 'refreshing') {
        children.push(h('div', { key: 'refreshing', style: { display: 'inline-block', fontSize: 13, padding: '2px 12px', borderRadius: 999, border: BORDER, background: 'rgba(128,128,128,0.08)', marginBottom: 14 } }, '正在刷新压缩视图…'));
      }
      if (counts.lockActive) {
        children.push(h('div', { key: 'status', style: { display: 'inline-block', fontSize: 13, padding: '2px 12px', borderRadius: 999, border: '1px solid rgba(245,158,11,0.4)', background: 'rgba(245,158,11,0.14)', marginBottom: 14 } }, '正在压缩…'));
      } else if (view.textsPending) {
        children.push(h('div', { key: 'status', style: { display: 'inline-block', fontSize: 13, padding: '2px 12px', borderRadius: 999, border: '1px solid rgba(245,158,11,0.4)', background: 'rgba(245,158,11,0.14)', marginBottom: 14 } }, '摘要不完整，请重试'));
      }

      children.push(
        h('div', {
          key: 'stats',
          style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 14, marginBottom: 26 },
        },
          statCard('现在多大', fmtTok(totals.surfaceTokens),
            '表面块占用 ≈ ' + totals.surfaceTokens + ' tokens',
            '表面块占用 ≈；其中约 ' + fmtTok(totals.candidateTokens) + ' 可压缩（不含工具定义）', 'tokens'),
          statCard('总共省下多少',
            view.cumulativeNetTokens === null || view.cumulativeNetTokens === undefined
              ? '—' : '≈' + fmtTok(view.cumulativeNetTokens),
            view.cumulativeNetTokens === null || view.cumulativeNetTokens === undefined
              ? undefined : '累计净省 ≈ ' + view.cumulativeNetTokens + ' tokens',
            '此刻仍生效的净省' + (view.uncomputableRows > 0 ? '；另有 ' + view.uncomputableRows + ' 笔暂时算不出' : ''),
            view.cumulativeNetTokens === null || view.cumulativeNetTokens === undefined ? null : 'tokens'),
          statCard('共压缩多少次', String(counts.compressCompleted), undefined,
            '插件 ' + counts.compressCompleted + ' 次 · 宿主原生 ' + counts.nativeCompressCompleted + ' 次', '次')),
      );

      if (transactions.length === 0) {
        children.push(h('div', {
          key: 'tx-empty',
          style: { border: '1px dashed rgba(128,128,128,0.4)', borderRadius: 10, padding: '14px 16px', opacity: 0.75, marginBottom: 12 },
        }, '还没有压缩记录——压缩发生后这里会逐笔出现'));
      } else {
        const txRows = transactions.map((tx) => {
          const key = tx.compactionId;
          const expanded = !collapsedTxs.has(key);
          const hasNet = tx.netTokens !== null && tx.netTokens !== undefined;
          const headParts = [
            h('span', { key: 'chev', style: { opacity: 0.55, fontSize: 12, width: 12, flex: 'none' } }, expanded ? '▾' : '▸'),
            h('span', { key: 'ochip' }, chip(ORIGIN_LABEL[tx.origin] || tx.origin, false)),
            h('span', { key: 'kchip' }, chip(TX_KIND_LABEL[tx.kind] || tx.kind, true)),
            hasNet
              ? h('span', { key: 'saved', style: { marginLeft: 'auto', fontSize: 14, flex: 'none' } },
                  '省了 ',
                  h('strong', { title: tx.netTokens + ' tokens', style: Object.assign({ fontWeight: 650 }, TABULAR) }, '≈' + fmtTok(tx.netTokens)))
              : h('span', { key: 'saved', style: { marginLeft: 'auto', fontSize: 13, fontStyle: 'italic', opacity: 0.6, flex: 'none' } }, '暂时算不出'),
          ];
          const parts = [
            h('div', {
              key: 'head', role: 'button', tabIndex: 0,
              style: { display: 'flex', alignItems: 'center', gap: 10, cursor: 'pointer' },
              onClick: () => setCollapsedTxs((s) => toggleIn(s, key)),
            }, headParts),
          ];
          if (expanded) {
            const detail = [];
            if (!hasNet) {
              detail.push(h('div', {
                key: 'note',
                style: { fontSize: 13, padding: '8px 12px', borderRadius: 8, marginBottom: 10, border: '1px solid rgba(245,158,11,0.35)', background: 'rgba(245,158,11,0.12)' },
              }, txNullNote(tx)));
            }
            detail.push(h('div', {
              key: 'nums',
              style: Object.assign({ display: 'flex', gap: 22, flexWrap: 'wrap', fontSize: 13, opacity: 0.85, marginBottom: 10 }, TABULAR),
            },
              h('span', null, '压前 ', h('b', { style: { fontWeight: 600 } }, '≈' + fmtTok(tx.grossTokens))),
              h('span', null, '摘要 ', h('b', { style: { fontWeight: 600 } }, '≈' + fmtTok(tx.summaryTokens))),
              h('span', null, '净省 ', h('b', { style: { fontWeight: 600 } }, '≈' + fmtTok(tx.netTokens)))));
            if (tx.summaryText !== null && tx.summaryText !== undefined) {
              detail.push(summaryPanel(tx.summaryText));
            }
            if (tx.checkpointBlockId !== null && tx.checkpointBlockId !== undefined) {
              detail.push(h('div', {
                key: 'blockid',
                style: { fontSize: 12, opacity: 0.55, marginTop: 8, fontFamily: 'ui-monospace, Consolas, monospace' },
              }, '现行检查点块 ' + tx.checkpointBlockId));
            }
            parts.push(h('div', {
              key: 'detail',
              style: { marginTop: 12, paddingTop: 12, borderTop: '1px dashed rgba(128,128,128,0.3)' },
            }, detail));
          }
          return h('div', {
            key: 'tx:' + key,
            style: { border: BORDER, borderRadius: 10, padding: '12px 16px', marginBottom: 10 },
          }, parts);
        });
        children.push(h('div', { key: 'tx-list', style: { marginBottom: 14 } },
          h('div', { style: { fontSize: 15, fontWeight: 650, marginBottom: 10, display: 'flex', alignItems: 'baseline', gap: 8 } },
            '逐笔明细',
            h('span', { style: { fontSize: 12, fontWeight: 400, opacity: 0.55 } },
              '共 ' + transactions.length + ' 笔 · 最新在前')),
          txRows));
      }

      const blockRows = blocks.map((blk) => {
        const isCheckpoint = blk.kind === 'checkpoint';
        const expanded = openBlocks.has(blk.id);
        const rowParts = [
          h('span', { key: 'id', style: { fontFamily: 'ui-monospace, Consolas, monospace', opacity: 0.7, width: 44, flex: 'none' } }, blk.id),
          h('span', { key: 'kind', style: { minWidth: 76 } }, KIND_LABEL[blk.kind] || blk.kind),
          h('span', { key: 'tok', style: Object.assign({ minWidth: 110 }, TABULAR), title: blk.tokens + ' tokens' },
            fmtTok(blk.tokens) + ' tokens'),
          h('span', {
            key: 'st',
            style: {
              fontSize: 12, padding: '2px 9px', borderRadius: 999,
              background: STATUS_BG[blk.status] || 'rgba(128,128,128,0.16)',
            },
          }, STATUS_LABEL[blk.status] || blk.status),
        ];
        if (isCheckpoint) {
          rowParts.push(h('button', {
            key: 'toggle', type: 'button',
            style: { marginLeft: 'auto', fontSize: 12, padding: '3px 10px', borderRadius: 6, border: BORDER, background: 'transparent', color: 'inherit', cursor: 'pointer', flex: 'none' },
            onClick: () => setOpenBlocks((s) => toggleIn(s, blk.id)),
          }, expanded ? '收起摘要' : '看摘要'));
        }
        const wrapParts = [
          h('div', {
            key: 'row',
            style: { display: 'flex', alignItems: 'center', gap: 10, padding: '9px 16px', flexWrap: 'wrap' },
          }, rowParts),
        ];
        if (isCheckpoint && expanded) {
          wrapParts.push(h('div', { key: 'sum', style: { margin: '0 16px 12px' } },
            summaryPanel(blk.summaryText === null || blk.summaryText === undefined ? '摘要不可用' : blk.summaryText)));
        }
        return h('div', {
          key: 'blk:' + blk.id,
          style: { borderBottom: '1px solid rgba(128,128,128,0.15)' },
        }, wrapParts);
      });

      children.push(
        h('div', { key: 'blocks', style: { marginBottom: 12 } },
          h('button', {
            type: 'button',
            style: { fontSize: 13, padding: '7px 16px', borderRadius: 999, border: BORDER, background: 'rgba(128,128,128,0.06)', color: 'inherit', cursor: 'pointer' },
            onClick: () => setBlocksOpen((v) => !v),
          }, (blocksOpen ? '▾ ' : '▸ ') + '块表（' + totals.surfaceBlockCount + ' 块）'),
          blocksOpen ? h('div', { style: { marginTop: 12, border: BORDER, borderRadius: 10, overflow: 'hidden' } }, blockRows) : null,
          h('div', { key: 'blocknote', style: { fontSize: 12, opacity: 0.55, marginTop: 8 } },
            '块号为本次快照编号')),
        h('div', {
          key: 'footer',
          style: { fontSize: 13, opacity: 0.75, marginTop: 6, paddingTop: 14, borderTop: '1px solid rgba(128,128,128,0.2)' },
        }, '已沉底原文 ' + totals.shadowedBlockCount + ' 块'),
      );

      // 宿主 .viewArea 是 flex column；flex item 的 cross-axis auto margin 会阻止 stretch，
      // 只给 maxWidth 会让根容器按内容 max-content 收缩（明细收起后整列变窄）。显式占满。
      return h('div', { ref: rootRef, style: { padding: '20px 24px 28px', width: '100%', minWidth: 0, maxWidth: 880, margin: '0 auto', lineHeight: 1.6, height: '100%', overflowY: 'auto', boxSizing: 'border-box' } }, children);
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'strata-compression',
          order: 25,
          label: () => '压缩',
        }, StrataCompressionView));
      },
    };
  },
});

// 全局压缩统计页签 · 呈现层（样式/图标/视图/plugin apply；同步 require react 与前两层）。
window.__ModuleLoader__.load({
  id: 'dsh-context-strata',
  chunk: 'client.view.js',
  deps: ['./client.format.js', './client.controller.js'],
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const {
      fmtTokens, fmtTime, fmtCount, formatCoverage, meterVersionNote,
      SORT_LABEL, groupFactsByDay, timeMilliseconds,
    } = require('./client.format.js');
    const { createStatsTransport, createStatsController, initialStatsState } = require('./client.controller.js');

    const FACTS_PAGE_SIZE = 10;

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
.strata-text-btn.is-primary:hover:not(:disabled) { color: light-dark(#fff, #062a22); }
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
/* 设置页布局规则（新增设置项先读此约定）：单面板通栏。所有设置项只放进 .strata-settings-cards 这一个面板（通栏宽、项间分隔线），不在面板外散放；禁止多卡并排、禁止等高拉伸——并排与等高必出高矮空框。DOM 顺序即阅读顺序：插件压缩、阈值、数据库维护。每项固定三行：标题行（标题靠左、当前状态靠右成药丸）→ 备注说明（整行）→ 选项行（控件与快捷操作同行，组间细分隔线）。卡内不得再嵌一层带边框面板；开关行在设置项内只留控件本身。确认条/结果/错误行挂在选项行下方整行展开，不把单项拉长空置。 */
.strata-settings-cards { background: var(--s-panel); border: 1px solid var(--s-border); border-radius: 16px; box-shadow: var(--s-shadow); overflow: hidden; width: 100%; }
.strata-settings-head { display: flex; align-items: center; gap: 14px; }
.strata-settings-title { margin: 0; font-size: 17px; font-weight: 650; }
.strata-settings-card { padding: 20px 22px; display: flex; flex-direction: column; gap: 9px; }
.strata-settings-card + .strata-settings-card { border-top: 1px solid var(--s-border); }
.strata-settings-title-row { display: flex; align-items: center; gap: 12px; min-height: 22px; }
.strata-settings-note { margin: 0; color: var(--s-muted); font-size: 12.5px; line-height: 1.7; }
.strata-settings-options { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.strata-settings-label { font-weight: 650; font-size: 13px; }
.strata-threshold-current { margin-left: auto; padding: 3px 9px; border-radius: 999px; background: var(--s-soft); color: var(--s-muted); font-size: 11.5px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.strata-threshold-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.strata-threshold-input { width: 130px; padding: 7px 10px; border-radius: 9px; border: 1px solid var(--s-border-strong); background: var(--s-soft); color: var(--s-text); font: inherit; }
.strata-threshold-input:disabled { opacity: .55; }
.strata-threshold-unit { color: var(--s-muted); font-size: 12px; }
.strata-threshold-presets { display: flex; gap: 8px; flex-wrap: wrap; }
.strata-threshold-sep { width: 1px; align-self: stretch; min-height: 22px; background: var(--s-border); margin: 0 4px; }
.strata-preset { padding: 5px 12px; border-radius: 999px; border: 1px solid var(--s-border); background: var(--s-soft); color: var(--s-text); cursor: pointer; font-size: 12px; }
.strata-preset:hover:not(:disabled) { border-color: var(--s-border-strong); }
.strata-preset:disabled { opacity: .55; cursor: default; }
.strata-threshold-range { color: var(--s-muted); font-size: 12.5px; }
.strata-threshold-error { color: var(--s-danger); font-size: 12px; }
.strata-threshold-saved { color: var(--s-accent); font-size: 12px; }
.strata-threshold-notes { color: var(--s-muted); font-size: 12.5px; line-height: 1.7; display: flex; flex-direction: column; gap: 2px; }
.strata-threshold-notes p { margin: 0; }
.strata-maintenance-confirm { padding: 10px 12px; border: 1px solid var(--s-border); border-radius: 12px; background: var(--s-soft); color: var(--s-text); font-size: 12px; display: flex; flex-direction: column; gap: 8px; }
.strata-maintenance-actions { display: flex; gap: 8px; flex-wrap: wrap; }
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
      const [maintenanceConfirm, setMaintenanceConfirm] = React.useState(false);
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

      function renderSwitchControl(forceDisabled) {
        const known = typeof state.compressionEnabled === 'boolean';
        const checked = known ? state.compressionEnabled : false;
        const pending = !!state.compressionPending;
        const disabled = !!forceDisabled || !known || pending;
        const stateText = pending ? '进行中…' : !known ? '未知' : (checked ? '开启' : '关闭');
        return [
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
            : null,
        ];
      }

      function renderCompressionSwitch(forceDisabled) {
        return h('div', { key: 'compression-switch', className: 'strata-switch-row' },
          h('span', { className: 'strata-switch-label' }, '插件压缩'),
          ...renderSwitchControl(forceDisabled));
      }

      function exactTitle(value) {
        return typeof value === 'number' && Number.isFinite(value)
          ? '精确值 ' + fmtExactTokens(value) + ' tokens'
          : undefined;
      }

      function fmtBytes(bytes) {
        if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '—';
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let value = Math.abs(bytes);
        let tier = 0;
        while (value >= 1024 && tier < units.length - 1) { value /= 1024; tier += 1; }
        const rounded = Math.round(value * 10) / 10;
        return (bytes < 0 ? '-' : '') + (Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)) + ' ' + units[tier];
      }

      function fmtSeconds(ms) {
        const safe = typeof ms === 'number' && Number.isFinite(ms) && ms >= 0 ? ms : 0;
        return (safe / 1000).toFixed(1) + ' s';
      }

      function fmtMinute(ms) {
        if (typeof ms !== 'number' || !Number.isFinite(ms)) return '时间未知';
        const date = new Date(ms);
        if (Number.isNaN(date.getTime())) return '时间未知';
        const pad = (n) => String(n).padStart(2, '0');
        return date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate())
          + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes());
      }

      function maintenanceResultText(result) {
        const base = result.vacuum === 'skipped-clean'
          ? '库已紧凑，仅刷新了查询统计，用时 ' + fmtSeconds(result.durationMs) + '。'
          : '完成，用时 ' + fmtSeconds(result.durationMs) + '：' + fmtBytes(result.beforeBytes)
            + ' → ' + fmtBytes(result.afterBytes) + '，释放 ' + fmtBytes(result.freedBytes) + '。';
        return result.optimize === 'failed' ? base + '统计刷新失败，可稍后重试（瘦身已完成）。' : base;
      }

      function maintenanceErrorText(error) {
        const code = error && typeof error.code === 'string' ? error.code : '';
        if (code === 'STORE_BUSY') return '数据库正忙，可能有其它连接正在读取或另一进程打开了库；稍后重试。';
        if (code === 'MAINTENANCE_IN_PROGRESS') return '维护正在进行中。';
        if (code === 'STORE_DISK_FULL') return '磁盘空间不足，维护无法完成，请先释放空间后重试。';
        if (code === 'maintenance-unsupported') return '当前宿主不支持数据库维护，请升级宿主后重试。';
        const message = error && typeof error.message === 'string' && error.message ? error.message : '维护失败';
        return '维护失败：' + message + (code ? '（' + code + '）' : '');
      }

      function renderMaintenanceCard() {
        const snapshot = state.maintenance;
        const known = !!snapshot && typeof snapshot === 'object'
          && typeof snapshot.dbBytes === 'number' && Number.isFinite(snapshot.dbBytes) && snapshot.dbBytes >= 0
          && typeof snapshot.freelistPages === 'number' && Number.isFinite(snapshot.freelistPages) && snapshot.freelistPages >= 0
          && typeof snapshot.pageCount === 'number' && Number.isFinite(snapshot.pageCount) && snapshot.pageCount > 0;
        const percent = known ? Math.round((snapshot.freelistPages / snapshot.pageCount) * 100) : null;
        const lowFreelist = known && (snapshot.freelistPages / snapshot.pageCount) < 0.05;
        const pending = !!state.maintenancePending;
        const unsupported = !!state.maintenanceError && state.maintenanceError.code === 'maintenance-unsupported';
        const canRun = typeof controller.runMaintenance === 'function';
        const buttonDisabled = !known || pending || unsupported || !canRun;
        const confirmOpen = !!maintenanceConfirm && !pending;
        const lastText = known && snapshot.lastMaintenance
          ? '上次维护 ' + fmtMinute(snapshot.lastMaintenance.at) + '，释放 ' + fmtBytes(snapshot.lastMaintenance.freedBytes)
          : '尚未维护';
        const statusLine = known
          ? '库大小 ' + fmtBytes(snapshot.dbBytes) + ' · 空闲页 ' + percent + '% · ' + lastText
          : '数据库状态未知';
        const confirmText = '将整库重写回收空闲空间并刷新查询统计，维护期间新写入排队等待数秒。'
          + '建议先暂停当前会话以免当前回合等待。'
          + (lowFreelist ? '空闲空间较少，本次主要收益是刷新查询统计。' : '');
        return h('div', { className: 'strata-settings-card' },
          h('div', { className: 'strata-settings-title-row' },
            h('div', { className: 'strata-settings-label' }, '数据库维护'),
            h('div', { className: 'strata-threshold-current' }, statusLine)),
          h('p', { className: 'strata-settings-note' }, '维护会对数据库做整库重写，执行期间数据库短暂不可用，建议在空闲时段执行；空闲页较少时瘦身收益有限。'),
          h('div', { className: 'strata-settings-options' },
            h('button', {
              type: 'button', className: 'strata-text-btn is-primary',
              disabled: buttonDisabled, onClick: () => setMaintenanceConfirm(true),
            }, pending ? '维护中…' : '优化并瘦身数据库')),
          confirmOpen
            ? h('div', { className: 'strata-maintenance-confirm' },
              h('div', null, confirmText),
              h('div', { className: 'strata-maintenance-actions' },
                h('button', {
                  type: 'button', className: 'strata-text-btn is-primary',
                  onClick: () => { setMaintenanceConfirm(false); controller.runMaintenance(); },
                }, '开始维护'),
                h('button', {
                  type: 'button', className: 'strata-text-btn',
                  onClick: () => setMaintenanceConfirm(false),
                }, '取消')))
            : null,
          !pending && state.maintenanceResult
            ? h('div', { className: 'strata-threshold-saved', role: 'status' }, maintenanceResultText(state.maintenanceResult))
            : null,
          !pending && state.maintenanceError
            ? h('div', { className: 'strata-threshold-error', role: 'alert' }, maintenanceErrorText(state.maintenanceError))
            : null);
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
            h('div', { className: 'strata-settings-card' },
              h('div', { className: 'strata-settings-title-row' },
                h('span', { className: 'strata-settings-label' }, '插件压缩')),
              h('p', { className: 'strata-settings-note' }, '开启后，上下文增长达到阈值时自动压缩较早内容；关闭后不再自动压缩，阈值设置仍会保留。'),
              h('div', { className: 'strata-settings-options' },
                ...renderSwitchControl(false),
                h('span', { className: 'strata-threshold-unit' }, '立即对所有会话生效'))),
            h('div', { className: 'strata-settings-card' },
            h('div', { className: 'strata-settings-title-row' },
              h('div', { className: 'strata-settings-label' }, '上下文增长提醒阈值'),
              h('div', { className: 'strata-threshold-current' }, growthKnown ? '当前 ' + fmtTokens(growth) + ' tokens' : '当前值未知')),
            h('div', { className: 'strata-threshold-notes' },
              h('div', { className: 'strata-threshold-range' }, '范围 5–1000k tokens（5000–1000000），支持小数如 12.5k'),
              h('p', null, '当前会话上下文较小时，提醒阈值会自动下调到窗口的四分之一。'),
              h('p', null, '关闭插件压缩时阈值仍保留，可预先设定。'),
              h('p', null, '保存后从下一轮判定起生效。')),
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
              }, '保存阈值'),
              h('span', { className: 'strata-threshold-sep', 'aria-hidden': 'true' }),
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
            errorText
              ? h('div', { className: 'strata-threshold-error', role: 'alert' }, errorText)
              : null,
            growthSaved
              ? h('div', { className: 'strata-threshold-saved', role: 'status' }, '已保存。')
              : null,
            )), renderMaintenanceCard()));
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
        const factsTotal = factsOrdinalTotal(hero && hero.compressCount);
        if (state.facts.error) {
          parts.push(alertRow('session-facts-error', '逐笔记录读取失败：' + state.facts.error + (facts.length > 0 ? '。下方保留已加载记录。' : ''), () => controller.retryFacts(), 'is-danger'));
        }
        if (facts.length > 0) {
          parts.push(h('div', { key: 'session-facts', className: 'strata-session-facts' },
            h('div', { className: 'strata-facts-head' },
              h('strong', null, '逐笔压缩记录'),
              h('span', null, '已加载 ' + facts.length + ' 条')),
            factsSlice.rows.map((fact, i) => renderFact(viewSessionId, fact, factsTotal - 1 - (factsSlice.offset + i))),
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

      // 明细倒序（最近在最上面）：服务端行序已是新→旧，逐笔编号用会话压缩总数倒数。
      // 总数缺失或小于已加载条数时按已加载条数兜底（同时发出的两路读取快照可能差一两笔）。
      function factsOrdinalTotal(count) {
        const loaded = (state.facts.rows || []).length;
        return Math.max(Number.isFinite(count) ? count : 0, loaded);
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
        const factsTotal = factsOrdinalTotal(selectedSession && selectedSession.compressCount);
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
              factsSlice.rows.map((fact, i) => renderFact(selectedId, fact, factsTotal - 1 - (factsSlice.offset + i))),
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
    return { plugin, displayTokens, fmtExactTokens, fmtLocalTime, netRatio };
  },
});

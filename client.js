// 全局压缩统计页签入口（纯 JS、零构建）。唯一数据源是插件自有的统计路由
// POST /api/context-strata/stats；不再读取会话投影，也不再等待逐笔补齐。
// 页签只展示库中已提交的统计事实：服务端负责排序、求和与分页，这里只做
// 格式化、游标管理与四态展示（已有结果、首次建立、刷新中、不可用）。
//
// 本文件只负责装配：三 chunk（format 纯展示 / controller 传输与状态机 /
// view 呈现与 plugin apply）经 deps 预声明由宿主先行下载注册，入口 factory
// 同步 require 后拼装 plugin 与测试面（__strataTest 键名与拆分前一致）。
// 开发环路注意：宿主 rev 只由本入口文件的 mtime/ctime/size 派生，只改 chunk
// 文件不会换 rev、可能取到缓存的旧 chunk；改 chunk 时请顺手触碰本文件。
window.__ModuleLoader__.load({
  id: 'dsh-context-strata',
  deps: ['./client.format.js', './client.controller.js', './client.view.js'],
  factory(require) {
    const format = require('./client.format.js');
    const controller = require('./client.controller.js');
    const view = require('./client.view.js');

    const plugin = view.plugin;
    // 只给测试直接驱动纯函数/控制器；宿主只读取 inject/apply。
    plugin.__strataTest = {
      createStatsTransport: controller.createStatsTransport,
      createStatsController: controller.createStatsController,
      fmtTokens: format.fmtTokens,
      fmtTime: format.fmtTime,
      formatCoverage: format.formatCoverage,
      meterVersionNote: format.meterVersionNote,
      groupFactsByDay: format.groupFactsByDay,
      initialStatsState: controller.initialStatsState,
      displayTokens: view.displayTokens,
      fmtLocalTime: view.fmtLocalTime,
      netRatio: view.netRatio,
      fmtExactTokens: view.fmtExactTokens,
    };
    return plugin;
  },
});

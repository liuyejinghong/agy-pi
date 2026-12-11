(() => {
  const STORAGE_KEY = 'agyRelay.lang';
  const LEGACY_STORAGE_KEY = 'agyPi.lang';

  const PRESET_ROLES = [
    '方案审查',
    '代码审查',
    '长文本审查',
    '外部 Worker',
    '连通测试',
    'Benchmark 评测',
  ];

  const ROLE_EN_MAP = {
    '方案审查': 'Plan Review',
    '代码审查': 'Code Review',
    '长文本审查': 'Long-Context Review',
    '外部 Worker': 'External Worker',
    '连通测试': 'Connectivity Test',
    'Benchmark 评测': 'Benchmark',
  };

  const DICT = {
    zh: {
      title: 'Agy Relay',
      refresh: '刷新',
      refreshTitle: '立即刷新配置与 Worker 状态',
      langBtn: 'EN',
      langTitle: 'Switch to English',
      readyCountSuffix: '可用',
      gatewayLabel: 'Magpie 本地网关',
      online: '在线',
      offline: '离线',
      piMissing: '未检测到 pi CLI',
      ocMissing: '未检测到 opencode CLI',
      zcMissing: '未检测到 ZCode',
      loginNeeded: '需登录 CLI',
      testConn: '测试',
      testing: '测试中…',
      tabWorkers: 'Workers',
      tabModels: '模型与运行时',
      tabUsage: '消耗统计',
      defaultBadge: '审查默认',
      workerBadge: 'Worker默认',
      setDefault: '设审查',
      setWorker: '设Worker',
      ctxPrefix: '上下文',
      syncedFromMagpie: '上下文与推理档位自动同步自 Pi / OpenCode / ZCode 目录',
      free: '免费',
      effortLabel: '推理强度',
      disabledBadge: '已停用',
      offlineBadge: '离线',
      otherModels: '其他可用模型 ({count})',
      filterAll: '全部',
      filterPi: 'Pi',
      filterOpenCode: 'OpenCode',
      filterZCode: 'ZCode',
      filterFree: '免费',
      searchModelsPlaceholder: '搜索模型或渠道…',
      noMatchingModels: '没有匹配的模型。',
      runtimesTitle: '内置运行时预设',
      cliToolsLabel: '宿主机工具',
      editTags: '标签',
      doneTags: '完成',
      addTagPlaceholder: '输入自定义标签…',
      addTagBtn: '添加',
      removeTagAria: '移除标签 {tag}',
      toggleModelAria: '切换启用 {name}',
      loading: '正在读取数据…',
      emptyNoModels: '未在 Pi、OpenCode 或 ZCode 目录中发现模型，请先登录渠道或配置 Magpie。',
      emptyNoEnabled: '尚未启用任何外部模型，请在下方展开列表一键启用。',
      emptyWorkers: '暂无 Worker 会话。通过 agy-relay worker run 启动可续聊任务。',
      showClosed: '显示已关闭',
      runningLabel: '运行中',
      idleLabel: '待命',
      failedLabel: '异常',
      closedLabel: '已关闭',
      status_running: '运行中',
      status_idle: '可续聊',
      status_completed: '已完成',
      status_failed: '失败',
      status_stopped: '已停止',
      status_orphaned: '失联',
      status_closed: '已关闭',
      stopBtn: '停止',
      closeBtn: '关闭回收',
      detailEvents: '事件流',
      detailDiff: '变更文件',
      detailInfo: '会话信息',
      noEvents: '暂无事件记录。',
      noDiff: '本次运行无工作区文件变更。',
      verifyPass: '验证通过',
      verifyFail: '验证失败',
      metricTurns: '轮次',
      metricCtx: '峰值上下文',
      metricCache: '缓存命中',
      metricSpeed: '速度',
      metricCost: '花费',
      usageRuns: '运行次数',
      usageCost: '总费用',
      usageCache: '平均缓存',
      usageOutput: '输出 Tokens',
      usageByModel: '按模型明细',
      usageEmpty: '该周期内暂无消耗记录。',
      days7: '近 7 天',
      days30: '近 30 天',
      statusSynced: '已同步模型目录',
      statusRefreshed: '已刷新 · 0 tokens',
      statusTesting: '正在测试连通性…',
      statusTestOk: '连通正常 · {model} ({thinking}) · {sec}s · {cost}',
      statusTestFail: '连接失败 · {error}',
      statusSavedDefault: '默认审查模型 → {id}',
      statusSavedWorker: '默认 Worker 模型 → {id}',
      statusSavedThinking: '{name} 推理 → {level}',
      statusSavedEnabled: '{id} 已启用',
      statusSavedDisabled: '{id} 已停用',
      statusSavedRoles: '{name} 角色标签已更新',
      statusWorkerStopped: '已发送停止信号 → {id}',
      statusWorkerClosed: '已关闭并回收 {id}（释放 {kb} KB）',
      statusError: '操作失败：{error}',
    },
    en: {
      title: 'Agy Relay',
      refresh: 'Refresh',
      refreshTitle: 'Refresh catalog and worker telemetry',
      langBtn: '中',
      langTitle: '切换为中文',
      readyCountSuffix: 'ready',
      gatewayLabel: 'Magpie Local Gateway',
      online: 'Online',
      offline: 'Offline',
      piMissing: 'pi CLI not found',
      ocMissing: 'opencode CLI not found',
      zcMissing: 'ZCode not found',
      loginNeeded: 'CLI login needed',
      testConn: 'Test',
      testing: 'Testing…',
      tabWorkers: 'Workers',
      tabModels: 'Models & Runtimes',
      tabUsage: 'Usage',
      defaultBadge: 'Reviewer',
      workerBadge: 'Worker',
      setDefault: 'Set Reviewer',
      setWorker: 'Set Worker',
      ctxPrefix: 'Context',
      syncedFromMagpie: 'Context window & reasoning levels synced from Pi / OpenCode / ZCode catalogs',
      free: 'Free',
      effortLabel: 'Reasoning',
      disabledBadge: 'Disabled',
      offlineBadge: 'Offline',
      otherModels: 'Other Available Models ({count})',
      filterAll: 'All',
      filterPi: 'Pi',
      filterOpenCode: 'OpenCode',
      filterZCode: 'ZCode',
      filterFree: 'Free',
      searchModelsPlaceholder: 'Filter models or providers…',
      noMatchingModels: 'No matching models.',
      runtimesTitle: 'Built-in Runtime Presets',
      cliToolsLabel: 'Host CLI Tools',
      editTags: 'Tags',
      doneTags: 'Done',
      addTagPlaceholder: 'Custom tag…',
      addTagBtn: 'Add',
      removeTagAria: 'Remove tag {tag}',
      toggleModelAria: 'Toggle {name}',
      loading: 'Loading…',
      emptyNoModels: 'No models found in Pi, OpenCode, or ZCode catalogs.',
      emptyNoEnabled: 'No external models enabled yet. Expand the list below to enable one.',
      emptyWorkers: 'No worker sessions yet. Start one with agy-relay worker run.',
      showClosed: 'Show closed',
      runningLabel: 'Running',
      idleLabel: 'Idle',
      failedLabel: 'Issues',
      closedLabel: 'Closed',
      status_running: 'Running',
      status_idle: 'Idle',
      status_completed: 'Done',
      status_failed: 'Failed',
      status_stopped: 'Stopped',
      status_orphaned: 'Orphaned',
      status_closed: 'Closed',
      stopBtn: 'Stop',
      closeBtn: 'Close',
      detailEvents: 'Events',
      detailDiff: 'Diff',
      detailInfo: 'Info',
      noEvents: 'No recorded events.',
      noDiff: 'No workspace file changes recorded.',
      verifyPass: 'Verify OK',
      verifyFail: 'Verify Fail',
      metricTurns: 'Turns',
      metricCtx: 'Peak Ctx',
      metricCache: 'Cache',
      metricSpeed: 'Speed',
      metricCost: 'Cost',
      usageRuns: 'Runs',
      usageCost: 'Total Cost',
      usageCache: 'Cache Hit',
      usageOutput: 'Output Tokens',
      usageByModel: 'Breakdown by Model',
      usageEmpty: 'No usage entries in this period.',
      days7: '7d',
      days30: '30d',
      statusSynced: 'Catalog synced',
      statusRefreshed: 'Refreshed · 0 tokens',
      statusTesting: 'Testing connectivity…',
      statusTestOk: 'OK · {model} ({thinking}) · {sec}s · {cost}',
      statusTestFail: 'Failed · {error}',
      statusSavedDefault: 'Default reviewer → {id}',
      statusSavedWorker: 'Default worker → {id}',
      statusSavedThinking: '{name} reasoning → {level}',
      statusSavedEnabled: 'Enabled {id}',
      statusSavedDisabled: 'Disabled {id}',
      statusSavedRoles: 'Updated tags for {name}',
      statusWorkerStopped: 'Stop signal sent → {id}',
      statusWorkerClosed: 'Closed {id} (reclaimed {kb} KB)',
      statusError: 'Error: {error}',
    },
  };

  let currentLang = 'zh';
  try {
    const saved = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') currentLang = saved;
  } catch {
    // Ignore storage restrictions
  }

  function getLang() {
    return currentLang;
  }

  function setLang(lang) {
    currentLang = lang === 'en' ? 'en' : 'zh';
    try {
      localStorage.setItem(STORAGE_KEY, currentLang);
    } catch {
      // Ignore storage restrictions
    }
    return currentLang;
  }

  function t(key, vars) {
    const table = DICT[currentLang] || DICT.zh;
    let text = table[key] ?? DICT.zh[key] ?? key;
    if (vars && typeof vars === 'object') {
      for (const [k, v] of Object.entries(vars)) {
        text = text.replaceAll(`{${k}}`, String(v ?? ''));
      }
    }
    return text;
  }

  function formatRole(role) {
    if (currentLang === 'en' && ROLE_EN_MAP[role]) {
      return ROLE_EN_MAP[role];
    }
    return role;
  }

  const api = {
    PRESET_ROLES,
    getLang,
    setLang,
    t,
    formatRole,
  };
  window.AgyRelayI18n = api;
  window.AgyPiI18n = api;
})();

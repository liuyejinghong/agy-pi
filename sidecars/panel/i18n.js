(() => {
  const STORAGE_KEY = 'agyPi.lang';

  const PRESET_ROLES = [
    '方案审查',
    '代码审查',
    '长文本审查',
    '连通测试',
    'Benchmark 评测',
  ];

  const ROLE_EN_MAP = {
    '方案审查': 'Plan Review',
    '代码审查': 'Code Review',
    '长文本审查': 'Long-Context Review',
    '连通测试': 'Connectivity Test',
    'Benchmark 评测': 'Benchmark',
  };

  const DICT = {
    zh: {
      title: '外部模型 (Pi)',
      refresh: '刷新',
      refreshTitle: '立即重读 Magpie 配置并探测网关',
      langBtn: 'EN',
      langTitle: 'Switch to English',
      readyCountSuffix: '可用',
      gatewayLabel: 'Magpie 本地网关',
      online: '在线',
      offline: '离线',
      piMissing: '未检测到 pi CLI',
      testConn: '测试连接',
      testing: '测试中…',
      defaultBadge: '默认审查模型',
      setDefault: '设为默认审查',
      ctxPrefix: '上下文',
      syncedFromMagpie: '上下文与推理档位实时同步自 Magpie',
      free: '免费',
      effortLabel: '推理强度',
      disabledBadge: '已停用',
      offlineBadge: '网关离线',
      otherModels: '其他可用 Magpie 模型 ({count})',
      editTags: '标签',
      doneTags: '完成',
      addTagPlaceholder: '输入自定义标签…',
      addTagBtn: '添加',
      removeTagAria: '移除标签 {tag}',
      toggleModelAria: '切换启用 {name}',
      loading: '正在读取 Magpie 模型目录…',
      emptyNoModels: '未在 Magpie 目录中发现模型，请先在 Magpie 配置渠道并同步。',
      emptyNoEnabled: '尚未启用任何外部模型，请在下方展开列表一键启用。',
      statusSynced: '上下文与推理档位实时同步自 Magpie（~/.pi/agent/models.json）',
      statusRefreshed: '已刷新配置 · 未消耗 token',
      statusTesting: '正在通过 Pi + Magpie 测试连通性…',
      statusTestOk: '连接测试通过 · {model} · {sec}s · 费用 {cost}',
      statusTestFail: '连接测试失败 · {error}',
      statusSavedDefault: '默认审查模型已设为 {id}',
      statusSavedThinking: '{name} 推理强度已调整为 {level}',
      statusSavedEnabled: '{id} 已启用',
      statusSavedDisabled: '{id} 已停用',
      statusSavedRoles: '{name} 角色标签已更新',
      statusError: '操作失败：{error}',
    },
    en: {
      title: 'External Models (Pi)',
      refresh: 'Refresh',
      refreshTitle: 'Re-read Magpie catalog and probe gateway',
      langBtn: '中',
      langTitle: '切换为中文',
      readyCountSuffix: 'ready',
      gatewayLabel: 'Magpie Local Gateway',
      online: 'Online',
      offline: 'Offline',
      piMissing: 'pi CLI not found',
      testConn: 'Test Connection',
      testing: 'Testing…',
      defaultBadge: 'Default Reviewer',
      setDefault: 'Set as Default',
      ctxPrefix: 'Context',
      syncedFromMagpie: 'Context window & reasoning levels synced from Magpie',
      free: 'Free',
      effortLabel: 'Reasoning',
      disabledBadge: 'Disabled',
      offlineBadge: 'Gateway Offline',
      otherModels: 'Other Magpie Models ({count})',
      editTags: 'Tags',
      doneTags: 'Done',
      addTagPlaceholder: 'Custom tag…',
      addTagBtn: 'Add',
      removeTagAria: 'Remove tag {tag}',
      toggleModelAria: 'Toggle {name}',
      loading: 'Loading Magpie model catalog…',
      emptyNoModels: 'No models found in Magpie catalog (~/.pi/agent/models.json).',
      emptyNoEnabled: 'No external models enabled yet. Expand the list below to enable one.',
      statusSynced: 'Context window & reasoning levels synced from Magpie (~/.pi/agent/models.json)',
      statusRefreshed: 'Catalog refreshed · 0 tokens used',
      statusTesting: 'Testing Pi + Magpie connectivity…',
      statusTestOk: 'Connection OK · {model} · {sec}s · Cost {cost}',
      statusTestFail: 'Connection failed · {error}',
      statusSavedDefault: 'Default reviewer set to {id}',
      statusSavedThinking: '{name} reasoning set to {level}',
      statusSavedEnabled: 'Enabled {id}',
      statusSavedDisabled: 'Disabled {id}',
      statusSavedRoles: 'Updated tags for {name}',
      statusError: 'Error: {error}',
    },
  };

  let currentLang = 'zh';
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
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

  window.AgyPiI18n = {
    PRESET_ROLES,
    getLang,
    setLang,
    t,
    formatRole,
  };
})();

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
      testConn: '测试',
      testing: '测试中…',
      defaultBadge: '默认',
      setDefault: '设默认',
      ctxPrefix: '上下文',
      syncedFromMagpie: '上下文与推理档位实时同步自 Magpie',
      free: '免费',
      effortLabel: '推理强度',
      disabledBadge: '已停用',
      offlineBadge: '离线',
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
      statusSynced: '已同步 Magpie 配置',
      statusRefreshed: '已刷新配置 · 0 tokens',
      statusTesting: '正在测试 Pi + Magpie 连通性…',
      statusTestOk: '连通正常 · {model} ({thinking}) · {sec}s · {cost}',
      statusTestFail: '连接失败 · {error}',
      statusSavedDefault: '默认审查模型 → {id}',
      statusSavedThinking: '{name} 推理 → {level}',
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
      testConn: 'Test',
      testing: 'Testing…',
      defaultBadge: 'Default',
      setDefault: 'Set Default',
      ctxPrefix: 'Context',
      syncedFromMagpie: 'Context window & reasoning levels synced from Magpie',
      free: 'Free',
      effortLabel: 'Reasoning',
      disabledBadge: 'Disabled',
      offlineBadge: 'Offline',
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
      statusSynced: 'Synced with Magpie',
      statusRefreshed: 'Refreshed · 0 tokens',
      statusTesting: 'Testing Pi + Magpie connectivity…',
      statusTestOk: 'OK · {model} ({thinking}) · {sec}s · {cost}',
      statusTestFail: 'Failed · {error}',
      statusSavedDefault: 'Default reviewer → {id}',
      statusSavedThinking: '{name} reasoning → {level}',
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

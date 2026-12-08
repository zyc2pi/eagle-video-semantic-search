/* 设置页：表单字段与配置键的声明式映射、打开/保存、模型下拉、服务日志与重启。
   新增设置只需在 FIELDS 加一行（及 index.html 控件与 Config.DEFAULTS），打开与保存自动同步。 */
const SettingsPanel = (() => {
  const { $, toast } = Dom;
  const modelLabels = new Map(Array.from($('cfg-model').options, (option) => [option.value, option.textContent]));
  // [控件 id, 配置键, 类型]；text 去首尾空白，number 空值为 NaN 交由 Config 校验报错，select/check 原样。
  const FIELDS = [
    ['cfg-project-root', 'projectRoot', 'text'],
    ['cfg-port', 'port', 'number'],
    ['cfg-model', 'modelName', 'select'],
    ['cfg-theme', 'theme', 'select'],
    ['cfg-thumb-cache-count', 'thumbnailCacheMaxEntries', 'number'],
    ['cfg-thumb-cache-mb', 'thumbnailCacheMaxMB', 'number'],
    ['cfg-visual-threshold', 'visualThreshold', 'number'],
    ['cfg-visual-margin', 'visualMargin', 'number'],
    ['cfg-visual-agg', 'visualAgg', 'select'],
    ['cfg-visual-centered', 'visualCentered', 'check'],
    ['cfg-visual-scene-frames', 'visualSceneFrames', 'number'],
    ['cfg-visual-video-frames', 'visualVideoFrames', 'number'],
    ['cfg-idx-sample-interval', 'indexSampleInterval', 'number'],
    ['cfg-idx-resolution', 'indexResolution', 'number'],
    ['cfg-idx-min-scene', 'indexMinSceneLen', 'number'],
    ['cfg-idx-batch', 'indexBatchSize', 'number'],
    ['cfg-idx-scene-threshold', 'indexSceneThreshold', 'number'],
    ['cfg-idx-localmax', 'indexLocalmaxOrder', 'number'],
    ['cfg-idx-frame-selection', 'indexFrameSelection', 'select'],
    ['cfg-idx-shot-detection', 'indexShotDetection', 'select'],
    ['cfg-idx-content-max', 'indexContentMaxFrames', 'number'],
    ['cfg-idx-fp16', 'indexFp16', 'check'],
    ['cfg-deepseek-key', 'deepseekKey', 'text'],
    ['cfg-ai-enhance', 'aiEnhance', 'check'],
    ['cfg-ai-expand', 'aiExpand', 'check'],
    ['cfg-ai-mode', 'aiMode', 'select'],
    ['cfg-ai-plan-preview', 'aiPlanPreview', 'check'],
    ['cfg-jev-rerank', 'jevRerank', 'check'],
    ['cfg-jev-top', 'jevRerankTopK', 'number'],
    ['cfg-jev-threshold', 'jevRerankThreshold', 'number'],
    ['cfg-jev-aesthetics', 'useAestheticScore', 'check'],
    ['cfg-auto-check-new', 'autoCheckNew', 'check'],
    ['cfg-eval-mode', 'evalMode', 'check'],
    ['cfg-auto-index', 'autoIndex', 'check'],
  ];
  let hooks = {};
  let modelRequest = 0;
  let catalogPollTimer = null;
  let lastDownloadingKeys = new Set();

  function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0) return '';
    const gb = bytes / (1024 ** 3);
    if (gb >= 0.1) return `${gb.toFixed(2)} GB`;
    return `${(bytes / (1024 ** 2)).toFixed(0)} MB`;
  }

  function stopCatalogPoll() {
    if (catalogPollTimer) {
      clearTimeout(catalogPollTimer);
      catalogPollTimer = null;
    }
  }

  function renderModelCatalog(items) {
    const container = $('model-catalog-list');
    if (!container) return;
    container.innerHTML = '';
    if (!items || items.length === 0) {
      container.innerHTML = '<p class="hint">暂无模型</p>';
      return;
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'model-catalog-item';

      const info = document.createElement('div');
      info.className = 'model-catalog-info';

      const head = document.createElement('div');
      head.className = 'model-catalog-head';

      const title = document.createElement('strong');
      title.textContent = item.title;
      head.appendChild(title);

      const badge = document.createElement('span');
      const isDownloading = item.status === 'downloading';
      badge.className = 'model-catalog-badge ' + (
        isDownloading ? 'is-downloading' : item.installed ? 'is-installed' : 'is-missing'
      );
      badge.textContent = isDownloading
        ? '下载中…'
        : item.installed
          ? `已安装 · ${formatBytes(item.disk_bytes) || item.size_hint}`
          : `未下载 · ${item.size_hint}`;
      head.appendChild(badge);
      info.appendChild(head);

      const description = document.createElement('div');
      description.className = 'model-catalog-unlock';
      description.textContent = item.unlocks;
      info.appendChild(description);

      if (item.status === 'downloading' && item.message) {
        const msg = document.createElement('div');
        msg.className = 'model-catalog-status';
        msg.textContent = item.message;
        info.appendChild(msg);
      } else if (item.status === 'error' && item.error) {
        const err = document.createElement('div');
        err.className = 'model-catalog-error';
        err.textContent = `下载失败：${item.error}`;
        info.appendChild(err);
      }

      const actions = document.createElement('div');
      actions.className = 'model-catalog-actions';

      if (isDownloading) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.disabled = true;
        btn.textContent = '下载中…';
        actions.appendChild(btn);
      } else if (!item.installed) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'primary';
        btn.textContent = '下载';
        btn.addEventListener('click', () => handleModelDownload(item));
        actions.appendChild(btn);
      } else if (item.optional) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.textContent = '删除';
        btn.addEventListener('click', () => handleModelDelete(item));
        actions.appendChild(btn);
      } else {
        const tag = document.createElement('span');
        tag.className = 'model-catalog-core';
        tag.textContent = '核心模型';
        actions.appendChild(tag);
      }

      row.appendChild(info);
      row.appendChild(actions);
      container.appendChild(row);
    }
  }

  async function refreshModelCatalog() {
    const container = $('model-catalog-list');
    if (!container) return;
    stopCatalogPoll();
    try {
      const items = await Api.listModelCatalog();
      renderModelCatalog(items);
      const nowDownloading = new Set(items.filter((m) => m.status === 'downloading').map((m) => m.key));
      for (const prevKey of lastDownloadingKeys) {
        if (!nowDownloading.has(prevKey)) {
          const finished = items.find((m) => m.key === prevKey);
          if (finished?.installed) {
            toast(`${finished.title} 下载完成`, false, 5000);
            populateModelSelect();
          } else if (finished?.status === 'error') {
            toast(`${finished.title} 下载失败：${finished.error || '请检查网络后重试'}`, true, 5000);
          }
        }
      }
      lastDownloadingKeys = nowDownloading;
      if (nowDownloading.size > 0 && $('settings-dialog')?.open) {
        catalogPollTimer = setTimeout(refreshModelCatalog, 2500);
      }
    } catch (error) {
      container.innerHTML = '';
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = `无法读取模型清单：${error.message}`;
      container.appendChild(p);
    }
  }

  async function handleModelDownload(item) {
    const mirror = $('cfg-model-mirror')?.checked !== false;
    try {
      await Api.downloadModel(item.key, mirror);
      lastDownloadingKeys.add(item.key);
      toast(`正在后台下载 ${item.title}（${item.size_hint}）`);
      await refreshModelCatalog();
    } catch (error) {
      toast(`启动下载失败：${error.message}`, true);
    }
  }

  async function handleModelDelete(item) {
    const sizeText = formatBytes(item.disk_bytes) || item.size_hint;
    if (!window.confirm(`删除本地模型「${item.title}」？\n\n依赖此模型的功能将暂停，重新下载后可恢复。`)) {
      return;
    }
    try {
      await Api.deleteModel(item.key);
      toast(`已删除 ${item.title}，释放 ${sizeText}`);
      populateModelSelect();
      await refreshModelCatalog();
    } catch (error) {
      toast(`删除模型失败：${error.message}`, true);
    }
  }

  function syncJevControls() {
    const disabled = !$('cfg-jev-rerank')?.checked;
    for (const id of ['cfg-jev-top', 'cfg-jev-threshold', 'cfg-jev-aesthetics']) {
      if ($(id)) $(id).disabled = disabled;
    }
  }

  function fill(cfg) {
    for (const [id, key, type] of FIELDS) {
      const value = cfg[key] ?? Config.DEFAULTS[key];
      if (type === 'check') $(id).checked = !!value;
      else $(id).value = value ?? '';
    }
    syncJevControls();
  }

  function read() {
    return Object.fromEntries(FIELDS.map(([id, key, type]) => {
      const input = $(id);
      if (type === 'check') return [key, input.checked];
      if (type === 'number') return [key, input.value === '' ? NaN : Number(input.value)];
      if (type === 'text') return [key, input.value.trim()];
      return [key, input.value || Config.DEFAULTS[key]];
    }));
  }

  // 动态模型列表（模型升级通道：models/ 目录放入新模型即出现在下拉）
  async function populateModelSelect() {
    const request = ++modelRequest;
    const select = $('cfg-model');
    try {
      const models = await Api.listModels();
      if (request !== modelRequest) return;
      // 过滤掉非嵌入模型（重排/多模态大模型/工具目录）
      const embeddable = models.filter((m) => !/reranker|minicpm|videojev|ffmpeg|shot_scale|dinov3|transnet/i.test(m.name));
      if (embeddable.length === 0) return; // 保留静态选项
      const current = select.value || Config.get().modelName;
      select.innerHTML = '';
      embeddable.forEach((m) => {
        const option = document.createElement('option');
        option.value = m.name;
        option.textContent = modelLabels.get(m.name) || m.name;
        select.appendChild(option);
      });
      if (!embeddable.some((m) => m.name === current)) select.add(new Option(modelLabels.get(current) || current, current));
      select.value = current;
    } catch { /* 服务不在线时保留静态选项 */ }
  }

  function open() {
    const cfg = Config.get();
    const select = $('cfg-model');
    if (![...select.options].some((option) => option.value === cfg.modelName)) {
      select.add(new Option(modelLabels.get(cfg.modelName) || cfg.modelName, cfg.modelName));
    }
    fill(cfg);
    populateModelSelect();
    refreshModelCatalog();
    $('settings-error').textContent = Config.getLoadError?.() || '';
    $('btn-recover-settings').classList.toggle('hidden', !Config.getLoadError?.());
    $('settings-dialog').showModal();
  }

  function save(event, recover = false) {
    event.preventDefault();
    $('settings-error').textContent = '';
    if (!$('settings-form').reportValidity()) return;
    try {
      const previous = Config.get();
      const values = read();
      if (values.port !== previous.port && Indexer.hasPendingJob()) {
        throw new Error('索引任务正在提交、监视或等待确认，请在任务结束后更改端口');
      }
      const modelChanged = values.modelName !== previous.modelName;
      const suggested = values.modelName.includes('fg-clip2') ? 11 : 21;
      Config.save({ ...values, ...(modelChanged ? { threshold: suggested } : {}) }, { recover });
      hooks.applied();
      if (modelChanged) {
        $('threshold').value = suggested;
        $('threshold-val').textContent = suggested;
        toast(`已切换模型，阈值建议调整为 ${suggested}，请对库重新建索引`);
      }
      if (Config.get().deepseekKey !== (previous.deepseekKey || '')) {
        toast('DeepSeek Key 已更新，点击设置里的「重启搜索服务」后生效', false, 5000);
      }
      hooks.setServiceStatus('offline', '配置已更新，正在重新连接…');
      $('settings-dialog').close();
      Service.ensure(hooks.setServiceStatus);
    } catch (error) {
      $('settings-error').textContent = error.message;
    }
  }

  function viewServiceLog() {
    const logPath = Service.logPath();
    try {
      if (!require('fs').existsSync(logPath)) {
        toast('日志文件还不存在（服务由插件启动后才会产生日志）', true);
        return;
      }
      eagle.shell.openPath(logPath);
    } catch (error) {
      toast(`打开日志失败：${error.message}`, true);
    }
  }

  async function restartService() {
    $('settings-dialog').close();
    hooks.setServiceStatus('starting', '正在重启搜索服务…');
    try {
      const resp = await Api.shutdown();
      if (!resp.ok) throw new Error(resp.data?.error || `停止请求失败（HTTP ${resp.status}）`);
    } catch (error) {
      if (await Api.health()) {
        toast(`重启失败：${error.message}`, true);
        hooks.setServiceStatus('online', '原搜索服务仍在运行');
        return;
      }
    }
    const deadline = Date.now() + 20000;
    while (await Api.health()) {
      if (Date.now() >= deadline) {
        toast('原搜索服务尚未退出，重启未完成', true);
        hooks.setServiceStatus('online', '原搜索服务仍在运行');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    await Service.ensure(hooks.setServiceStatus);
  }

  /* hooks: setServiceStatus(state, message)；applied() 在配置保存成功后应用主题/缓存/自动索引。 */
  function init(options) {
    hooks = options;
    const form = $('settings-form');
    const tabs = [...form.querySelectorAll('[role="tab"]')];
    function selectTab(tab) {
      for (const button of tabs) {
        const active = button === tab;
        button.setAttribute('aria-selected', String(active));
        button.tabIndex = active ? 0 : -1;
        $(button.getAttribute('aria-controls')).hidden = !active;
      }
    }
    tabs.forEach((tab, index) => {
      tab.addEventListener('click', () => selectTab(tab));
      tab.addEventListener('keydown', (event) => {
        const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length,
          ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        selectTab(tabs[next]);
        tabs[next].focus();
      });
    });
    form.addEventListener('invalid', (event) => {
      if (form.querySelector(':invalid') !== event.target) return;
      const panel = event.target.closest('[role="tabpanel"]');
      if (panel) selectTab($(panel.getAttribute('aria-labelledby')));
      const details = event.target.closest('details');
      if (details) details.open = true;
    }, true);
    $('cfg-jev-rerank')?.addEventListener('change', syncJevControls);
    $('btn-refresh-model-catalog')?.addEventListener('click', refreshModelCatalog);
    $('settings-dialog')?.addEventListener('close', stopCatalogPoll);
  }

  return { init, open, save, viewServiceLog, restartService, populateModelSelect, FIELDS };
})();

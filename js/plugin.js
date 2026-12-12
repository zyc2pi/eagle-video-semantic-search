/* 入口：初始化、主题、服务状态、事件接线 */
(() => {
  const { $, esc, toast, h } = Dom;
  let serviceOnline = false;
  let pluginReady = false;
  let windowShown = false;
  let lastIndexSummary = null;
  let indexMode = 'all';
  let refineSource = null;
  let refineContextGeneration = 0;
  let autoCheckScheduled = false;
  const INDEX_MODES = {
    all: '索引整个库',
    folder: '索引选中文件夹',
    selected: '索引选中素材',
  };

  function applyTheme() {
    const theme = Config.get().theme || 'auto';
    const dark = theme === 'dark' || (theme === 'auto' && (
      typeof eagle.app.isDarkColors === 'function' ? eagle.app.isDarkColors() : true
    ));
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  }

  let settingsAutoOpened = false;

  function clearIndexCaches() {
    coverageGeneration += 1;
    pendingCoverage.clear();
    coverageSnapshots.clear();
    lastIndexSummary = null;
    if (typeof SearchCache !== 'undefined') SearchCache.clear();
  }

  function setServiceStatus(state, message) {
    const wasOnline = serviceOnline;
    serviceOnline = state === 'online';
    if (!serviceOnline || !wasOnline) clearIndexCaches();
    $('service-dot').className = `dot ${state}`;
    $('service-text').textContent = state === 'starting' ? '加载搜索服务…' : message;
    $('service-text').hidden = serviceOnline;
    $('service-status').title = message;
    $('service-status').setAttribute('aria-label', message);
    Search.setServiceState?.(state, message);
    updateButtons();
    if (serviceOnline && !wasOnline) {
      Search.retryThumbnails();
      refreshIndexHint();
      if (!autoCheckScheduled) {
        autoCheckScheduled = true;
        setTimeout(() => { if (!Indexer.isRunning()) Warehouse.autoCheckNewMaterials(); }, 20000);
      }
      Indexer.recover(indexHandlers()).then((job) => {
        if (job) {
          $('index-progress').classList.remove('hidden');
          $('index-progress-text').textContent = job.state === 'done' ? '正在补全上次全库索引的主题清理…' : '已恢复未完成索引任务的监视';
          updateButtons();
        }
      }).catch((error) => console.warn('[索引任务恢复]', error));
    }
    // 新机器上项目路径多半不对：首次检测到路径无效时自动弹出设置页引导配置
    if (state === 'offline' && !settingsAutoOpened
        && /项目路径无效|找不到便携 Python/.test(message)) {
      settingsAutoOpened = true;
      openSettings();
    }
  }

  function updateButtons() {
    const indexing = Indexer.isRunning() || Search.isBusy() || (typeof FrameSearch !== 'undefined' && FrameSearch.isBusy())
      || (typeof ShotAnalysis !== 'undefined' && ShotAnalysis.isBusy());
    // 可取消的搜索进行中，搜索按钮保持可点，再点一下即取消（见 onSearchButton）
    const cancellable = !!Search.isCancellable?.();
    const searchBtn = $('btn-search');
    searchBtn.disabled = cancellable ? false : (!serviceOnline || indexing);
    searchBtn.classList.toggle('cancellable', cancellable);
    if (cancellable) { searchBtn.textContent = '搜索中…'; searchBtn.title = '再点一下取消搜索'; }
    else if (searchBtn.title === '再点一下取消搜索') searchBtn.removeAttribute('title');
    $('btn-sequence-search').disabled = !serviceOnline || indexing;
    $('btn-refine-results').disabled = !serviceOnline || indexing || !Search.hasResults();
    $('result-refine-weight').disabled = indexing;
    $('refine-search-submit').disabled = !serviceOnline || indexing;
    ['btn-index-primary', 'btn-index-menu-toggle'].forEach((id) => {
      $(id).disabled = !serviceOnline || indexing;
    });
    if (indexing) closeIndexModeMenu();
    $('btn-frame-visual').disabled = !serviceOnline || indexing;
    $('btn-frame-continue').disabled = !serviceOnline || indexing;
    if (typeof Warehouse !== 'undefined') Warehouse.syncBatchUpdate?.();
    if (typeof ShotAnalysis !== 'undefined') ShotAnalysis.updateButton();
    Search.refreshWelcome?.();
  }

  function closeIndexModeMenu() {
    $('index-mode-menu').classList.add('hidden');
    $('index-mode-picker').classList.remove('open');
    $('btn-index-menu-toggle').setAttribute('aria-expanded', 'false');
  }

  function toggleIndexModeMenu() {
    if ($('btn-index-menu-toggle').disabled) return;
    const opening = $('index-mode-menu').classList.contains('hidden');
    $('index-mode-menu').classList.toggle('hidden', !opening);
    $('index-mode-picker').classList.toggle('open', opening);
    $('btn-index-menu-toggle').setAttribute('aria-expanded', String(opening));
  }

  function selectIndexMode(mode) {
    if (!Object.prototype.hasOwnProperty.call(INDEX_MODES, mode)) return;
    indexMode = mode;
    $('btn-index-primary').textContent = INDEX_MODES[mode];
    document.querySelectorAll('[data-index-mode]').forEach((option) => {
      const active = option.dataset.indexMode === mode;
      option.classList.toggle('active', active);
      option.setAttribute('aria-checked', String(active));
    });
    closeIndexModeMenu();
  }

  // ---------- 建索引 ----------
  function indexHandlers() {
    return {
      onSettled() { updateButtons(); },
      onConnection(online, message) {
        setServiceStatus(online ? 'online' : 'offline', message);
        $('index-progress-text').textContent = message;
      },
      onProgress(status) {
        const pct = status.total > 0 ? Math.round((status.current / status.total) * 100) : 0;
        $('index-bar-fill').style.width = `${pct}%`;
        const queued = status.queued > 0 ? `（队列还有 ${status.queued} 个任务）` : '';
        $('index-progress-text').textContent =
          status.state === 'queued' ? `任务已排队${queued}` : `${status.current}/${status.total}  ${status.current_video || '准备中…'}${queued}`;
      },
      onTerminal() {
        // 失败或任务记录丢失也可能发生在部分写入后，不能继续使用旧结果。
        clearIndexCaches();
      },
      async onDone(status) {
        let cleanup = null;
        let cleanupError = '';
        if (status.state === 'done' && (status.prune_missing || status.cleanup_after_retry) && status.source === 'semantic-search') {
          $('index-progress-text').textContent = '正在清理主题中的失效素材…';
          refineContextGeneration += 1;
          refineSource = null;
          try {
            const library = await Bridge.resolveLibraryIdentity();
            if (library.id !== status.library_id) throw new Error('素材库已切换，请回到原库再次索引以清理主题');
            cleanup = await Warehouse.pruneMissingVideos(library.path, { expectedCount: libraryVideoCount(library.id) });
          } catch (error) { cleanupError = error?.message || String(error); }
        }
        $('index-progress').classList.add('hidden');
        updateButtons();

        let outcome = { newSkipped: 0, newFailed: 0 };
        try {
          const refreshed = await refreshIndexHint({ announceOutcome: true });
          if (refreshed) outcome = refreshed;
        } catch { /* refreshIndexHint 内部已记录错误 */ }
        if (status.state === 'cancelled') {
          toast(`已停止索引（已完成 ${status.current}/${status.total}，已写入部分保留，再次点击可增量续跑）`, false, 5000);
        } else {
          let message = `索引完成：本轮处理 ${status.total} 个视频`;
          if (outcome.newSkipped > 0) {
            message += `，其中 ${outcome.newSkipped} 个无有效场景已跳过`;
          }
          if (outcome.newFailed > 0) {
            message += `，${outcome.newFailed} 个处理失败`;
          }
          if (status.pruned > 0) {
            message += `，清理 ${status.pruned} 项失效索引记录`;
          }
          if (cleanup?.topics) message += `，整理 ${cleanup.topics} 个主题（移除 ${cleanup.matches} 个失效片段）`;
          if (cleanupError) message += `；主题清理未完成：${cleanupError}`;
          if (outcome.newSkipped > 0 || outcome.newFailed > 0) {
            message += '（详情见服务日志）';
          }
          toast(message, !!cleanupError, cleanupError ? 10000 : 6000);
          // 新素材进入索引后，在后台按各主题原条件探测新命中（提示不覆盖本条索引结果）。
          if (status.state === 'done') setTimeout(() => Warehouse.autoCheckNewMaterials(), 8000);
        }
        return cleanup !== null && !cleanupError;
      },
      onError(message) {
        $('index-progress').classList.add('hidden');
        updateButtons();
        toast(`索引失败：${message}`, true, 6000);
      },
    };
  }

  // 每库上次确认的全库视频数，用于识别 Eagle 清单异常缩减；存储不可用时降级为本次会话。
  const LIBRARY_COUNT_KEY = 'eagle-semantic-library-video-counts';
  const sessionLibraryCounts = {};
  function libraryVideoCount(libraryId) {
    try {
      const value = JSON.parse(localStorage.getItem(LIBRARY_COUNT_KEY) || '{}')[libraryId];
      if (Number.isSafeInteger(value)) return value;
    } catch { /* 使用会话记录。 */ }
    return sessionLibraryCounts[libraryId] || 0;
  }
  function rememberLibraryVideoCount(libraryId, count) {
    sessionLibraryCounts[libraryId] = count;
    try {
      const counts = JSON.parse(localStorage.getItem(LIBRARY_COUNT_KEY) || '{}');
      counts[libraryId] = count;
      localStorage.setItem(LIBRARY_COUNT_KEY, JSON.stringify(counts));
    } catch { /* 保留会话记录。 */ }
  }
  function abnormalShrink(previous, current) {
    return previous > 0 && (current === 0 || (previous >= 20 && current < previous * 0.7));
  }

  // 全库索引提交前核对：清单骤减或会清理主题片段时需要确认；自动索引遇到骤减直接放弃。
  async function confirmFullIndex(mode, trigger, videos, library) {
    const previous = libraryVideoCount(library.id);
    const shrink = abnormalShrink(previous, videos.length);
    if (trigger === 'auto') {
      if (shrink) {
        console.warn(`[AutoIndex] 素材清单 ${videos.length} 个，少于上次的 ${previous} 个，已跳过自动全库同步`);
        return false;
      }
      rememberLibraryVideoCount(library.id, videos.length);
      return true;
    }
    toast('正在核对素材清单与主题中的失效片段…', false, 2500);
    let preview = null;
    let previewError = '';
    try { preview = await Warehouse.previewPrune(library.path, videos); }
    catch (error) { previewError = error?.message || String(error); }
    if (!shrink && !previewError && !preview?.matches && trigger !== 'shortcut') {
      rememberLibraryVideoCount(library.id, videos.length);
      return true;
    }
    const body = [`将对当前库 ${videos.length} 个视频${mode === 'rebuild' ? '全量重建' : '同步'}索引${previous ? `（上次全库 ${previous} 个）` : ''}，并清理已不在库中的素材的索引记录。`];
    if (shrink) body.push(h('p', { className: 'form-error', text: `素材数量比上次少了 ${previous - videos.length} 个。如果 Eagle 仍在加载或同步，请取消并稍后再试，否则对应索引和主题片段会被清理。` }));
    if (previewError) body.push(h('p', { className: 'form-error', text: `无法预先统计主题清理：${previewError}` }));
    else if (preview.matches) {
      body.push(`索引完成后，${preview.topics} 个主题将移除共 ${preview.matches} 个已删除素材的片段（主题可从「备份 / 回收站」恢复）：`);
      const list = h('ul', { className: 'confirm-list' }, preview.affected.slice(0, 8)
        .map((topic) => h('li', { text: `${topic.name}：${topic.count}/${topic.total} 个片段` })));
      if (preview.affected.length > 8) list.append(h('li', { text: `…另有 ${preview.affected.length - 8} 个主题` }));
      body.push(list);
    } else body.push('主题中没有需要清理的片段。');
    const confirmed = await Dom.confirm({ title: mode === 'rebuild' ? '确认全量重建索引' : '确认索引整个库', body,
      confirmText: shrink ? '仍然继续' : '开始索引', danger: shrink || !!preview?.matches });
    if (confirmed) rememberLibraryVideoCount(library.id, videos.length);
    return confirmed;
  }

  async function startIndexing(mode, { trigger = 'button', canSubmit } = {}) {
    if (Search.isBusy()) { toast('搜索进行中，请稍候再建索引'); return; }
    closeIndexModeMenu();
    await ensureIndexOutcomeBaseline();
    if (canSubmit && !canSubmit()) return;
    // 自动检查期间可能发生手工提交；进入 start 后 submitting 本身就为 true。
    if (trigger === 'auto' && Indexer.hasPendingJob()) return;
    const result = await Indexer.start(mode, indexHandlers(), {
      canSubmit,
      beforeSubmit: (videos, library) => (!canSubmit || canSubmit()) && confirmFullIndex(mode, trigger, videos, library),
    });
    updateButtons();
    if (!result.started) {
      if (!result.cancelled) toast(result.message, true);
      else if (trigger === 'auto') console.warn('[AutoIndex]', result.message);
      return;
    }
    $('index-bar-fill').style.width = '0%';
    $('index-progress-text').textContent = `已提交 ${result.count} 个视频，等待任务开始…`;
    $('index-progress').classList.remove('hidden');
    updateButtons();
  }

  async function stopIndexing() {
    $('btn-stop-index').disabled = true;
    $('index-progress-text').textContent = '正在停止…（当前视频处理完后停止）';
    const r = await Indexer.cancel();
    $('btn-stop-index').disabled = false;
    if (!r.ok) toast(r.message, true);
  }

  let excludingFolder = false;
  const scopeController = createScopeController(() => pluginVisible);
  const { updateScopeButton, resetSearchScope, pollFollowedFolders, setScopeFollow, resetScopeIfLibraryChanged,
    scopeContext, isScopeContextCurrent, applySessionScope, openScopeDialog, addSelectedScopeFolders, applyScopeDialog, resolveSearchScope } = scopeController;

  // ---------- 视觉检索（以图搜视频 / 以片搜片） ----------
  async function doVisualSearch(payload, label) {
    if (!serviceOnline || Indexer.isRunning()) {
      toast('搜索服务未就绪或正在建索引', true);
      return;
    }
    const btn = $('btn-search');
    hideResolvedIndexHintForSearch();
    btn.disabled = true;
    btn.textContent = '搜索中…';
    toast(`正在以${label}搜索相似场景…`);
    try {
      const scope = await resolveSearchScope();
      const r = await Search.runVisual(payload, scope, label);
      if (r.cancelled || r.stale) return;
      if (!r.ok) toast(r.message, true, 5000);
      else if (r.count === 0) toast('没有相似场景（可在设置中降低视觉阈值）');
      else toast(`找到 ${r.count} 个相似场景`);
    } catch (e) {
      console.error(e);
      toast(`搜索出错：${e.message}`, true, 5000);
    } finally {
      btn.textContent = Search.isBusy() ? '搜索中…' : '搜索';
      updateButtons();
    }
  }

  // ---------- 搜索历史（自绘下拉，原生 datalist 在 Electron 里定位/收起有问题）----------
  function pushHistory(query) {
    const old = Config.get().history || [];
    const history = [query, ...old.filter((q) => q !== query)].slice(0, 20);
    Config.save({ history });
    renderHistory();
  }

  function historyPanelVisible() {
    return !$('history-panel').classList.contains('hidden');
  }

  function toggleHistoryPanel(show) {
    const panel = $('history-panel');
    const target = typeof show === 'boolean' ? show : panel.classList.contains('hidden');
    panel.classList.toggle('hidden', !target);
    if (target) renderHistory();
  }

  function renderHistory() {
    const panel = $('history-panel');
    panel.innerHTML = '';
    const history = Config.get().history || [];
    if (history.length === 0) {
      panel.innerHTML = '<div class="history-empty">还没有搜索历史</div>';
      return;
    }
    history.forEach((q) => {
      const item = document.createElement('div');
      item.className = 'history-item';
      const text = document.createElement('span');
      text.className = 'h-text';
      text.textContent = q;
      const del = document.createElement('button');
      del.className = 'h-del';
      del.textContent = '✕';
      del.title = '删除这条历史';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        Config.save({ history: (Config.get().history || []).filter((x) => x !== q) });
        renderHistory();
      });
      item.appendChild(text);
      item.appendChild(del);
      item.addEventListener('click', () => {
        $('query').value = q;
        toggleHistoryPanel(false);
        doSearch();
      });
      panel.appendChild(item);
    });
  }

  // ---------- 结果存档 ----------
  function saveResults() {
    Warehouse.saveCurrent();
  }

  async function openIndexJobs() {
    let dialog = $('index-jobs-dialog');
    if (!dialog) {
      dialog = document.createElement('dialog');
      dialog.id = 'index-jobs-dialog';
      dialog.className = 'settings-form';
      document.body.appendChild(dialog);
    }
    dialog.replaceChildren();
    const title = document.createElement('h3'); title.textContent = '当前库的索引任务'; dialog.appendChild(title);
    const body = document.createElement('div'); body.className = 'index-jobs-list'; dialog.appendChild(body);
    const actions = document.createElement('div'); actions.className = 'dialog-actions'; dialog.appendChild(actions);
    const close = document.createElement('button'); close.type = 'button'; close.textContent = '关闭'; close.onclick = () => dialog.close(); actions.appendChild(close);
    if (!dialog.open) dialog.showModal();
    body.textContent = '正在读取…';
    try {
      const library = await Bridge.resolveLibraryIdentity();
      const jobs = await Api.listIndexJobs(library.id);
      body.textContent = `库 ID：${library.id}（搬家关联时使用；复制库不应复用）`;
      if (!jobs.length) body.appendChild(document.createTextNode('；暂无任务。旧索引仍保留，新版按独立库身份重建或离线迁移。'));
      for (const job of jobs.sort((a, b) => (b.created_at || 0) - (a.created_at || 0))) {
        const row = document.createElement('details');
        const summary = document.createElement('summary');
        const labels = { queued: '排队中', running: '运行中', cancelling: '停止中', done: '已完成', error: '失败', cancelled: '已停止', interrupted: '已中断' };
        summary.textContent = `${labels[job.state] || job.state} · ${job.source || '未知来源'} · ${job.current || 0}/${job.total || 0} · ${new Date((job.created_at || 0) * 1000).toLocaleString()}`;
        row.appendChild(summary);
        const detail = document.createElement('pre'); detail.className = 'job-details';
        const header = `${job.job_id}\n${job.error || ''}\n`;
        detail.textContent = header;
        row.appendChild(detail);
        let active = ['queued', 'running', 'cancelling'].includes(job.state);
        const action = document.createElement('button');
        action.type = 'button'; action.textContent = active ? '停止此任务' : '仅重试失败项';
        action.hidden = !active;
        const key = require('crypto').randomUUID();
        action.onclick = async () => {
          action.disabled = true;
          try {
            if ((await Bridge.resolveLibraryIdentity()).id !== library.id) throw new Error('素材库已切换');
            if (active) { const result = await Api.cancelIndex(job.job_id); if (!result.ok) throw new Error(result.data?.error || '取消失败'); }
            else {
              clearIndexCaches();
              const retry = Indexer.retry(job.job_id, key, indexHandlers());
              updateButtons();
              await retry;
              $('index-bar-fill').style.width = '0%';
              $('index-progress-text').textContent = '已提交失败项重试，等待任务开始…';
              $('index-progress').classList.remove('hidden');
            }
            await openIndexJobs();
          } catch (error) { detail.textContent += `\n${error.message}`; action.disabled = false; }
          finally { updateButtons(); }
        };
        row.appendChild(action);
        let loadingDetails = false;
        let loadedDetails = false;
        row.ontoggle = async () => {
          if (!row.open || loadingDetails || loadedDetails) return;
          loadingDetails = true;
          detail.textContent = `${header}正在读取文件明细…`;
          try {
            const record = await Api.indexStatus(job.job_id, { resultsLimit: 500 });
            const results = record.file_results || [];
            const labels = { indexed: '已索引', skipped: '跳过', failed: '失败', missing: '源文件缺失', not_processed: '未处理' };
            const priority = { failed: 0, missing: 1, not_processed: 2, skipped: 3 };
            const counts = record.file_counts || {};
            const stateOf = (item) => item.state || item.status || 'unknown';
            const exceptions = [];
            for (const item of results) {
              const state = stateOf(item);
              if (!record.file_counts) counts[state] = (counts[state] || 0) + 1;
              if (state !== 'indexed') exceptions.push(item);
            }
            exceptions.sort((a, b) => (priority[stateOf(a)] ?? 4) - (priority[stateOf(b)] ?? 4));
            const countsText = Object.entries(labels)
              .filter(([state]) => counts[state] > 0)
              .map(([state, label]) => `${label} ${counts[state]}`).join(' · ');
            const lines = exceptions.slice(0, 500).map((item) =>
              `${stateOf(item)}: ${item.path}${item.reason || item.error ? ` — ${item.reason || item.error}` : ''}`);
            const resultCount = record.file_result_count ?? exceptions.length;
            detail.textContent = [
              job.job_id, record.error, countsText,
              record.file_results_truncated || counts.indexed > 0 ? '已省略正常索引项。' : '',
              resultCount > 500 ? `共 ${resultCount} 条文件明细，显示前 500 条。` : '',
              ...lines,
            ].filter(Boolean).join('\n');
            active = ['queued', 'running', 'cancelling'].includes(record.state || job.state);
            action.textContent = active ? '停止此任务' : '仅重试失败项';
            action.hidden = !active && !(record.retryable_count ?? results.some((item) => item.retryable));
            loadedDetails = !active;
          } catch (error) { detail.textContent = `${header}读取文件明细失败：${error.message}。收起后可重新展开。`; }
          finally { loadingDetails = false; }
        };
        body.appendChild(row);
      }
    } catch (error) { body.textContent = error.message; }
  }

  // ---------- 未索引提醒 / 静默自动索引 ----------
  // 覆盖清单（索引内全部视频路径）体积随库线性增长，开窗、索引完成、自动索引每 10 分钟都会读取。
  // Lance revision 不包含 skipped/failed 清单，跨轮复用必须由服务核对联合版本。
  const pendingCoverage = new Map();
  const coverageSnapshots = new Map();
  let coverageGeneration = 0;
  async function countMissingVideos() {
    const generation = coverageGeneration;
    const library = eagle.library.path;
    const { modelName, port } = Config.get();
    const ensureCurrent = () => {
      const cfg = Config.get();
      if (generation !== coverageGeneration || library !== eagle.library.path
          || modelName !== cfg.modelName || port !== cfg.port) throw new Error('索引状态已变化，已忽略旧覆盖清单');
    };
    const videos = await Bridge.collectLibraryVideos();
    const { paths: indices, revisions } = await Search.findLibraryIndexes(modelName, { withRevisions: true });
    ensureCurrent();
    const coverages = [];
    for (let i = 0; i < indices.length; i += 1) {
      const key = JSON.stringify([port, library, indices[i], revisions[i]]);
      const request = pendingCoverage.get(key) || Api.indexCoverage(indices[i], coverageSnapshots.get(key));
      pendingCoverage.set(key, request);
      try {
        const coverage = await request;
        ensureCurrent();
        coverages.push(coverage);
        coverageSnapshots.delete(key);
        if (coverage.coverageRevision) {
          coverageSnapshots.set(key, coverage);
          if (coverageSnapshots.size > 4) coverageSnapshots.delete(coverageSnapshots.keys().next().value);
        }
      } finally {
        if (pendingCoverage.get(key) === request) pendingCoverage.delete(key);
      }
    }
    return Bridge.summarizeIndexCoverage(videos, coverages, { fileExists: Bridge.libraryVideoFileExists });
  }

  async function ensureIndexOutcomeBaseline() {
    const cfg = Config.get();
    const library = eagle.library.path || '';
    if (cfg.indexOutcomeLibrary === library) return;
    try {
      const summary = lastIndexSummary || await countMissingVideos();
      lastIndexSummary = summary;
      Config.save({
        indexOutcomeLibrary: library,
        indexOutcomeSkipped: summary.skipped,
        indexOutcomeFailed: summary.failed,
      });
    } catch (e) {
      console.warn('初始化索引结果提示基线失败', e);
    }
  }

  function hideResolvedIndexHintForSearch() {
    if (lastIndexSummary && lastIndexSummary.missing === 0 && !lastIndexSummary.offline) {
      $('index-hint').classList.add('hidden');
    }
  }

  async function refreshIndexHint({ announceOutcome = false } = {}) {
    if (!serviceOnline) return;
    if (Indexer.isRunning() && !announceOutcome) return;
    const generation = coverageGeneration;
    const hint = $('index-hint');
    try {
      const library = await Bridge.resolveLibraryIdentity();
      const legacy = await Indexer.detectLegacyIndex(library.path, library.index_name);
      if (generation !== coverageGeneration) return;

      // 静默记录旧索引检测结果，不在UI显示，避免打扰用户
      if (legacy && legacy.count > 0) {
        console.info('[旧索引检测] 发现旧索引，但已配置为静默模式');
        console.info('[旧索引检测] 旧索引:', legacy.name, '记录数:', legacy.count);
        console.info('[旧索引检测] 新索引:', legacy.currentName);
        console.info('[旧索引检测] 如需查看迁移步骤，请在控制台调用: window.showLegacyMigration()');
        // 暴露全局方法供开发者或agent手动调用
        window.showLegacyMigration = () => LibraryTools.showLegacyMigration(legacy);
        // 不返回，继续显示正常的索引提示
      }

      const summary = await countMissingVideos();
      if (generation !== coverageGeneration) return;
      lastIndexSummary = summary;
      Search.setIndexSummary?.(summary);

      const cfg = Config.get();
      const libraryPath = eagle.library.path || '';
      const sameLibrary = cfg.indexOutcomeLibrary === libraryPath;
      const delta = Bridge.indexOutcomeDelta(summary, {
        skipped: cfg.indexOutcomeSkipped,
        failed: cfg.indexOutcomeFailed,
      }, announceOutcome && sameLibrary);
      Config.save({
        indexOutcomeLibrary: libraryPath,
        indexOutcomeSkipped: summary.skipped,
        indexOutcomeFailed: summary.failed,
      });

      hint.textContent = Bridge.indexHintText(summary);
      hint.title = summary.missing > 0 ? '检测到新视频，完成增量索引后会更新提示'
        : summary.offline > 0 ? '磁盘找不到源文件。可在设置页「索引覆盖清单」中定位，再在 Eagle 中检查。' : '';
      hint.classList.toggle('warn', summary.missing > 0 || summary.offline > 0);
      hint.classList.toggle('hidden', summary.missing === 0 && !summary.offline);
      hint.classList.remove('legacy-index');
      return { ...summary, newSkipped: delta.skipped, newFailed: delta.failed };
    } catch (e) {
      console.warn('索引对比失败', e);
      return { newSkipped: 0, newFailed: 0 };
    }
  }

  const AUTO_INDEX_INTERVAL_MS = 10 * 60 * 1000;
  let autoIndexTimer = null;
  let autoIndexGeneration = 0;
  let pluginVisible = false;

  async function autoIndexTick() {
    if (!pluginVisible || !Config.get().autoIndex || Indexer.hasPendingJob()) return;
    const generation = autoIndexGeneration;
    const canSubmit = () => generation === autoIndexGeneration && pluginVisible && Config.get().autoIndex && !Search.isBusy();
    try {
      if (!serviceOnline && !(await Service.ensure(setServiceStatus))) return;
      if (!canSubmit() || Indexer.hasPendingJob()) return;
      const { missing, stale } = await countMissingVideos();
      if (!canSubmit() || Indexer.hasPendingJob()) return;
      if (missing > 0 || stale > 0) {
        console.log(
          `[AutoIndex] 发现 ${missing} 个新视频、${stale} 个失效路径，自动同步索引`,
        );
        await startIndexing('all', { trigger: 'auto', canSubmit });
      }
    } catch (e) {
      console.warn('[AutoIndex] 检查失败', e);
    }
  }

  function applyAutoIndexSetting() {
    autoIndexGeneration += 1;
    if (autoIndexTimer) {
      clearInterval(autoIndexTimer);
      autoIndexTimer = null;
    }
    if (pluginVisible && Config.get().autoIndex) {
      autoIndexTimer = setInterval(autoIndexTick, AUTO_INDEX_INTERVAL_MS);
      autoIndexTick(); // 开启后立即检查一次
    }
  }

  /* Ctrl+V 粘贴图片 → 以图搜视频 */
  function handlePaste(e) {
    if (document.querySelector('dialog[open]')) return;
    const items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    for (const it of items) {
      if (it.type && it.type.startsWith('image/')) {
        e.preventDefault();
        const file = it.getAsFile();
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => doVisualSearch({ image_base64: reader.result }, '剪贴板图片');
        reader.readAsDataURL(file);
        return;
      }
    }
  }

  // ---------- 搜索 ----------
  function openRefineSearch() {
    if (!serviceOnline || Indexer.isRunning() || Search.isBusy()) return;
    const matches = Search.getAllMatches();
    if (!matches.length) { toast('当前筛选下没有可继续搜索的镜头'); return; }
    const recipe = Search.getRecipe();
    refineSource = { matches, library: eagle.library.path, modelName: recipe?.config.modelName,
      time: Search.getArchiveTime(), generation: refineContextGeneration,
      label: Warehouse.getCurrentName() || (recipe?.refinement
        ? `${recipe.refinement.label} → ${Search.getLastQuery()}` : Search.getLastQuery()) || '当前结果' };
    $('refine-search-summary').textContent = `在「${refineSource.label}」的 ${matches.length} 个镜头中继续搜索（包括尚未滚动显示的结果）。`;
    $('refine-search-query').value = '';
    $('refine-search-weight').value = 10;
    $('refine-search-old').textContent = '0';
    $('refine-search-new').textContent = '10';
    $('refine-search-error').textContent = '';
    $('refine-search-dialog').showModal();
    $('refine-search-query').focus();
  }

  async function doRefineSearch(event) {
    event.preventDefault();
    const source = refineSource;
    const query = $('refine-search-query').value.trim();
    if (!query || !source || $('refine-search-submit').disabled) return;
    const weight = Number($('refine-search-weight').value);
    $('refine-search-submit').disabled = true;
    try {
      // 候选已包含当前所有筛选；继续搜索无需再扫描全库解析文件夹或日期。
      const context = { config: SearchRecipe.options(Config.get()), library: source.library,
        scope: { mode: 'all' }, time: source.time, paths: null };
      if (source !== refineSource || source.generation !== refineContextGeneration
          || source.library !== eagle.library.path) return;
      if (!serviceOnline || Indexer.isRunning() || Search.isBusy()) throw new Error('搜索服务未就绪或正在处理其他任务');
      $('refine-search-dialog').close();
      hideResolvedIndexHintForSearch();
      const result = await Search.refine(query, Number($('threshold').value), context, source, weight);
      if (result.cancelled || result.stale) return;
      if (!result.ok) { toast(result.message, true, 5000); return; }
      $('query').value = query;
      SearchRecipe.writeTime(source.time);
      toast(result.count ? `在原结果中找到 ${result.count} 个匹配镜头` : '当前权重和阈值下没有结果，可调整权重或筛选条件');
      pushHistory(query);
    } catch (error) {
      if ($('refine-search-dialog').open) $('refine-search-error').textContent = error.message;
      else toast(`搜索出错：${error.message}`, true, 5000);
    } finally { updateButtons(); }
  }

  async function doSearch() {
    const query = $('query').value.trim();
    if (!query) return;
    hideResolvedIndexHintForSearch();
    const btn = $('btn-search');
    btn.disabled = true;
    btn.textContent = '搜索中…';
    try {
      const cfg = Config.get();
      const threshold = parseFloat($('threshold').value);
      const steps = ExampleSearch.parseSequence(query);
      if (steps) {
        // 「A → B」直接走时序搜索；每步按当前阈值在服务端过滤，不弹 AI 改写预览。
        Config.save({ threshold });
        const r = await ExampleSearch.sequence(steps, cfg.sequenceMaxGap ?? 5, threshold);
        ExampleSearch.report(r);
        if (r.ok) pushHistory(query);
        return;
      }
      let aiPlan = null;
      if (cfg.aiEnhance && cfg.aiPlanPreview && serviceOnline) {
        btn.textContent = 'AI 改写中…';
        aiPlan = await AiPlanReview.review(query, cfg);
        if (aiPlan === undefined) return;
        btn.textContent = '搜索中…';
      }
      const scope = await resolveSearchScope();
      Config.save({ threshold });
      const r = await Search.run(query, threshold, scope, aiPlan);
      if (r.cancelled || r.stale) return;
      if (!r.ok) toast(r.message, true, 5000);
      else if (r.count === 0) toast('当前筛选下没有结果，可调整筛选条件');
      else {
        toast(`找到 ${r.count} 个匹配场景`);
        pushHistory(query);
      }
    } catch (e) {
      console.error(e);
      toast(`搜索出错：${e.message}`, true, 5000);
    } finally {
      btn.textContent = Search.isBusy() ? '搜索中…' : '搜索';
      updateButtons();
    }
  }

  // ---------- 设置（表单读写见 settingsPanel.js） ----------
  const openSettings = () => SettingsPanel.open();

  async function rebuildIndex() {
    $('settings-dialog').close();
    toast('开始全量重建当前库索引（清理失效条目并应用当前索引参数）…', false, 5000);
    await startIndexing('rebuild');
  }

  let organizeSelection = null;
  let organizing = false;

  function updateSelectionActions() {
    const matches = Search.getSelectedMatches() || [];
    $('btn-clear-selection').disabled = organizing || Search.isBusy() || matches.length === 0;
    const targets = Bridge.selectionTargets(matches);
    $('selection-count').textContent = matches.length
      ? `已选 ${matches.length} 个片段 / ${targets.ids.length} 个素材` : '';
    for (const id of ['btn-selection-tag', 'btn-selection-folder']) {
      $(id).disabled = organizing || Search.isBusy() || targets.ids.length === 0;
    }
    $('btn-selection-timeline').disabled = Search.isBusy() || matches.length === 0;
    $('btn-selection-exclude-folder').disabled = organizing || excludingFolder || Search.isBusy()
      || targets.ids.length !== 1 || targets.missing > 0;
    // 预览区「⋯」菜单中的同类操作只作用于当前预览片段。
    const preview = Bridge.selectionTargets(previewMatches());
    for (const id of ['btn-preview-tag', 'btn-preview-folder']) {
      $(id).disabled = organizing || Search.isBusy() || preview.ids.length === 0;
    }
    const noPreview = Search.isBusy() || !Search.getActiveMatch();
    for (const id of ['btn-preview-topic-add', 'btn-preview-topic-remove', 'btn-preview-topic-score', 'btn-preview-timeline']) {
      $(id).disabled = noPreview;
    }
    Search.setFolderExcludeDisabled?.(organizing || excludingFolder || Search.isBusy()
      || preview.ids.length !== 1 || preview.missing > 0);
    ExampleSearch.updateButtons();
  }

  const previewMatches = () => [Search.getActiveMatch()].filter(Boolean);

  async function applyFolderExclusions(folders, target, stillValid) {
    if (!folders?.length) return false;
    const config = Config.get();
    const next = { scopeMode: config.scopeMode, scopeFolderIds: [...config.scopeFolderIds],
      scopeExcludeFolderIds: [...config.scopeExcludeFolderIds] };
    // 实时跟随开启时记为另排除，跟随的文件夹变化后仍生效；否则整个库改为排除模式。
    if (!config.scopeFollow && next.scopeMode === 'all') next.scopeMode = 'exclude';
    const ids = !config.scopeFollow && next.scopeMode === 'exclude' ? next.scopeFolderIds : next.scopeExcludeFolderIds;
    folders.forEach((folder) => { if (folder?.id && !ids.includes(folder.id)) ids.push(folder.id); });
    if (!(await applySessionScope(next, target, stillValid))) return false;
    toast(folders.length === 1
      ? `已排除「${folders[0].path}」及其子文件夹`
      : `已排除该素材所在的全部 ${folders.length} 个文件夹及其子文件夹`);
    return true;
  }

  async function excludePreviewFolders(folders, itemId) {
    if (organizing || excludingFolder || Search.isBusy() || !folders?.length) return;
    const target = scopeContext();
    const stillValid = () => {
      const selection = Bridge.selectionTargets(previewMatches());
      return isScopeContextCurrent(target) && selection.ids.length === 1 && selection.ids[0] === itemId && !selection.missing;
    };
    if (!stillValid()) return;
    excludingFolder = true;
    updateSelectionActions();
    try {
      const current = await Bridge.smallestItemFolders(itemId);
      if (!stillValid()) return;
      if (!folders.every((folder) => current.some((value) => value.id === folder.id))
          || (folders.length > 1 && folders.length !== current.length)) {
        throw new Error('素材所属文件夹已变化，请重新选择');
      }
      await applyFolderExclusions(folders, target, stillValid);
    } catch (error) { Search.refreshFolders?.(); toast(error.message, true); }
    finally { excludingFolder = false; updateSelectionActions(); }
  }

  /* getMatches：已选片段或当前预览片段；处理期间对象变化即放弃。 */
  async function excludeSelectedFolder(getMatches = () => Search.getSelectedMatches()) {
    const button = $('btn-selection-exclude-folder');
    if (button.disabled) return;
    const target = scopeContext();
    const itemId = Bridge.selectionTargets(getMatches()).ids[0];
    const stillSelected = () => {
      const selection = Bridge.selectionTargets(getMatches());
      return isScopeContextCurrent(target) && selection.ids.length === 1 && selection.ids[0] === itemId && !selection.missing;
    };
    excludingFolder = true;
    updateSelectionActions();
    let dialog;
    try {
      const folders = await Bridge.smallestItemFolders(itemId);
      if (!stillSelected()) return;
      let chosen = [folders[0]];
      if (folders.length > 1) {
        chosen = await new Promise((resolve) => {
          dialog = document.createElement('dialog');
          dialog.className = 'warehouse-batch-dialog';
          dialog.id = 'exclude-folder-dialog';
          const heading = document.createElement('h3');
          heading.textContent = '素材属于多个最小文件夹，请选择要排除的文件夹';
          dialog.appendChild(heading);
          const list = document.createElement('div');
          list.className = 'exclude-folder-options';
          folders.forEach((candidate) => {
            const optionBtn = document.createElement('button');
            optionBtn.type = 'button'; optionBtn.textContent = candidate.path;
            optionBtn.addEventListener('click', () => { resolve([candidate]); dialog.close(); });
            list.appendChild(optionBtn);
          });
          const allBtn = document.createElement('button');
          allBtn.type = 'button'; allBtn.textContent = `排除全部（${folders.length} 个文件夹）`;
          allBtn.addEventListener('click', () => { resolve(folders); dialog.close(); });
          list.appendChild(allBtn);
          dialog.appendChild(list);
          const cancel = document.createElement('button');
          cancel.textContent = '取消'; cancel.type = 'button';
          cancel.addEventListener('click', () => dialog.close());
          dialog.addEventListener('close', () => resolve(null), { once: true });
          dialog.appendChild(cancel); document.body.appendChild(dialog); dialog.showModal();
        });
      }
      if (!chosen?.length || !stillSelected()) return;
      await applyFolderExclusions(chosen, target, stillSelected);
    } catch (error) { toast(error.message, true); }
    finally { dialog?.remove(); excludingFolder = false; updateSelectionActions(); }
  }

  function openOrganize(kind, matches = Search.getSelectedMatches()) {
    if (organizing || Search.isBusy()) return;
    const targets = Bridge.selectionTargets(matches);
    if (!targets.ids.length) return;
    organizeSelection = { ...targets, kind, library: eagle.library.path };
    $('organize-title').textContent = kind === 'tag' ? '添加标签' : '添加到 Eagle 新文件夹';
    $('organize-summary').textContent = `将处理 ${targets.ids.length} 个素材（重复片段已合并）`
      + (targets.missing ? `，另有 ${targets.missing} 个失效素材将跳过` : '')
      + (kind === 'folder' ? '。在当前库根目录创建新文件夹。' : '。');
    $('organize-name').value = Warehouse.getCurrentName() || Search.getLastQuery() || '搜索结果';
    $('organize-name').disabled = false;
    $('organize-submit').disabled = false;
    $('organize-submit').textContent = '添加';
    $('organize-cancel').textContent = '取消';
    $('organize-status').textContent = '';
    $('organize-dialog').showModal();
    $('organize-name').select();
  }

  async function submitOrganize(event) {
    event.preventDefault();
    if (organizing || !organizeSelection) return;
    const name = $('organize-name').value.trim();
    if (!name) { $('organize-status').textContent = '请输入名称'; return; }
    organizing = true;
    $('organize-submit').disabled = true;
    $('organize-name').disabled = true;
    $('organize-cancel').disabled = true;
    $('organize-status').textContent = '正在添加…';
    updateSelectionActions();
    try {
      const selection = organizeSelection;
      const result = await Bridge.organizeItems(selection.ids, selection.kind, name, selection.library, selection.folderId);
      selection.folderId = result.folderId;
      selection.ids = result.items.filter((item) => item.status === 'failed').map((item) => item.id);
      $('organize-status').textContent = `完成：成功 ${result.success} 个，失败 ${result.failed} 个，失效跳过 ${result.missing + selection.missing} 个。`
        + (result.folderId ? `新文件夹：${name}。` : '')
        + (result.failed ? '\n成功项已保留，可仅重试失败项：\n' + result.items.filter((item) => item.status !== 'success').map((item) => `${item.name}：${item.reason}`).join('\n') : '');
      if (result.success && selection.kind === 'folder') {
        Search.refreshFolders?.();
      }
      if (result.success && selection.kind === 'tag') Search.refreshTags?.();
      if (result.failed) {
        $('organize-submit').textContent = '仅重试失败项';
        $('organize-submit').disabled = false;
      }
    } catch (error) {
      $('organize-status').textContent = `操作未完成：${error.message}。已完成的修改会保留。`;
      $('organize-submit').disabled = false;
      $('organize-submit').textContent = '重试';
    } finally {
      organizing = false;
      $('organize-cancel').disabled = false;
      $('organize-cancel').textContent = '关闭';
      updateSelectionActions();
    }
  }

  // ---------- 快捷键系统 ----------
  function initShortcuts() {
    // Ctrl+K: 聚焦搜索框
    Shortcuts.register('ctrl+k', () => {
      const focusQuery = (tries = 30) => {
        const query = $('query');
        if (query.offsetParent !== null) { query.focus(); query.select(); return; }
        if (tries > 0) requestAnimationFrame(() => focusQuery(tries - 1));
      };
      // 主题页和仓库页隐藏搜索框，先回到新搜索（恢复原搜索会话）再聚焦。
      if ($('query').offsetParent === null) $('topic-search').click();
      focusQuery();
    }, { description: '聚焦搜索框' });

    // Ctrl+I: 开始索引（全库模式提交前一律确认）
    Shortcuts.register('ctrl+i', () => {
      if (!$('btn-index-primary').disabled) {
        startIndexing(indexMode, { trigger: 'shortcut' });
      }
    }, { description: '开始索引' });

    // Ctrl+B: 打开仓库。Ctrl+W 可能被宿主窗口当作关闭快捷键。
    Shortcuts.register('ctrl+b', () => {
      Warehouse.open();
    }, { description: '打开仓库' });

    // Ctrl+,: 打开设置
    Shortcuts.register('ctrl+,', () => {
      openSettings();
    }, { description: '打开设置' });

    // Escape: 关闭对话框
    Shortcuts.register('escape', (e) => {
      const openDialog = document.querySelector('dialog[open]');
      // 原生 Escape 会派发可取消的 cancel 事件，保留各业务的忙碌保护。
      if (openDialog?.hasAttribute('data-no-escape')) e.preventDefault();
    }, { description: '关闭对话框', preventDefault: false });

    // Ctrl+/: 显示快捷键帮助
    Shortcuts.register('ctrl+/', () => {
      showShortcutsHelp();
    }, { description: '显示快捷键帮助' });

    // 以下按键由结果网格、预览与收录弹窗各自处理，这里只登记说明，供帮助分组显示。
    if (Shortcuts.describe) {
      [['Esc', '依次关闭菜单 → 收起预览 → 清空选择'], ['← / →', '切换预览片段；未预览时移动并选中'], ['↑ / ↓', '按列移动或切换预览'], ['Shift + 方向键', '扩展选择'],
        ['Enter', '打开预览'], ['空格', '播放 / 暂停；未预览时勾选当前卡片'], [', / .', '逐帧后退 / 前进'],
        ['S', '把预览片段添加到主题'], ['X', '不要这类（反馈结果中）'],
        ['Ctrl + Z', '撤销最近一次收录或改分']].forEach(([keys, text]) => Shortcuts.describe(keys, text, 'results'));
      [['← / →', '切换片段'], ['↑ / ↓', '调整 0.1 分'], ['Ctrl + ↑ / ↓', '调整 1 分'], ['1 – 5', '输入框外快速填分']]
        .forEach(([keys, text]) => Shortcuts.describe(keys, text, 'manualAdd'));
    }
  }

  function showShortcutsHelp() {
    const keyLabel = (key) => ({ ctrl: 'Ctrl', escape: 'Esc', shift: 'Shift', alt: 'Alt' }[key] || key.toUpperCase());
    const scopes = [['global', '全局'], ['results', '结果与审片'], ['manualAdd', '人工收录与评分']];
    const entries = [...Shortcuts.getAll(), ...(Shortcuts.getDocs ? Shortcuts.getDocs() : [])];
    const row = (s) => h('div', { className: 'shortcut-item' },
      h('span', { className: 'shortcut-keys' }, s.display
        ? h('kbd', { text: s.display })
        : s.shortcut.split('+').map((key, i) => [i ? ' + ' : null, h('kbd', { text: keyLabel(key) })])),
      h('span', { text: s.description }));
    const dialog = h('dialog', { className: 'shortcuts-help-dialog' },
      h('h3', { text: '快捷键列表' }),
      h('div', { className: 'shortcuts-list' }, scopes.map(([scope, title]) => {
        const items = entries.filter((s) => (s.scope || 'global') === scope);
        return items.length ? [h('h4', { className: 'shortcuts-group', text: title }), items.map(row)] : null;
      })),
      h('div', { className: 'dialog-actions' },
        h('button', { type: 'button', text: '关闭', onclick: () => dialog.close() })));
    document.body.appendChild(dialog);
    dialog.showModal();
    dialog.addEventListener('close', () => dialog.remove());
  }

  // ---------- 初始化 ----------
  function wireEvents() {
    const menus = [...document.querySelectorAll('.compact-menu')];
    const filterMenu = $('result-filter-menu');
    const colorMenu = $('color-menu');
    const positionFilterMenu = () => {
      const menu = [filterMenu, colorMenu].find((item) => item.open);
      if (!menu) return;
      const content = menu.querySelector('.menu-content');
      const anchor = menu.querySelector('summary').getBoundingClientRect();
      const top = Math.min(anchor.bottom + 7, window.innerHeight - 120);
      content.style.left = `${Math.max(12, Math.min(anchor.right - content.offsetWidth, window.innerWidth - content.offsetWidth - 12))}px`;
      content.style.top = `${top}px`;
      content.style.maxHeight = `${Math.max(100, window.innerHeight - top - 12)}px`;
    };
    window.addEventListener('resize', positionFilterMenu);
    const mainWorkspace = document.querySelector('.main-workspace');
    new ResizeObserver(positionFilterMenu).observe(mainWorkspace);
    mainWorkspace.addEventListener('scroll', positionFilterMenu, { passive: true });
    const selectionMenu = $('result-selection-menu');
    const selectionContent = selectionMenu.querySelector('.menu-content');
    const resetContextMenu = () => {
      selectionContent.classList.remove('result-context-menu');
      selectionContent.style.removeProperty('left');
      selectionContent.style.removeProperty('top');
    };
    const closeContextMenu = () => {
      if (!selectionContent.classList.contains('result-context-menu')) return;
      selectionMenu.open = false;
      resetContextMenu();
    };
    selectionMenu.querySelector('summary').addEventListener('click', resetContextMenu);
    $('results').addEventListener('contextmenu', (event) => {
      event.preventDefault();
      menus.forEach((menu) => { if (menu !== selectionMenu) menu.open = false; });
      selectionContent.classList.add('result-context-menu');
      selectionMenu.open = true;
      const box = selectionContent.getBoundingClientRect();
      selectionContent.style.left = `${Math.max(8, Math.min(event.clientX, window.innerWidth - box.width - 8))}px`;
      selectionContent.style.top = `${Math.max(8, Math.min(event.clientY, window.innerHeight - box.height - 8))}px`;
      selectionContent.querySelector('button:not(.hidden):not(:disabled)')?.focus({ preventScroll: true });
    });
    $('results').addEventListener('scroll', closeContextMenu);
    document.addEventListener('contextmenu', (event) => {
      if (!$('results').contains(event.target) && !selectionMenu.contains(event.target)) closeContextMenu();
    });
    window.addEventListener('resize', closeContextMenu);
    window.addEventListener('blur', closeContextMenu);
    document.addEventListener('search-context', () => { scopeController.invalidateContext(); closeContextMenu(); });
    document.addEventListener('result-scope-changed', updateScopeButton);
    document.addEventListener('search-scope-clear', () => resetSearchScope());
    $('scope-follow').addEventListener('change', (event) => setScopeFollow(event.target.checked));
    $('topic-scope-follow').addEventListener('change', (event) => setScopeFollow(event.target.checked));
    setInterval(pollFollowedFolders, scopeController.pollInterval);
    window.addEventListener('focus', () => pollFollowedFolders());
    document.addEventListener('search-busy', closeContextMenu);
    menus.forEach((menu) => {
      menu.addEventListener('toggle', () => {
        if (menu.open) menus.forEach((other) => { if (other !== menu) other.open = false; });
        else if (menu === selectionMenu) resetContextMenu();
        if (menu === filterMenu || menu === colorMenu) positionFilterMenu();
      });
      menu.addEventListener('click', (event) => {
        if (event.target.closest('button') && menu !== filterMenu && menu !== colorMenu) menu.open = false;
      });
    });
    document.addEventListener('click', (event) => {
      menus.forEach((menu) => { if (!menu.contains(event.target)) menu.open = false; });
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && menus.some((menu) => menu.open)) {
        const menu = menus.find((value) => value.open);
        menus.forEach((value) => { value.open = false; });
        menu.querySelector('summary').focus();
      }
    });
    // 代理按钮（选中操作栏、预览区主按钮）：点击转发到原按钮，可用与隐藏状态随原按钮同步。
    const proxies = [...document.querySelectorAll('[data-proxy]')];
    const syncProxy = (proxy) => {
      const target = $(proxy.dataset.proxy);
      if (!target) return;
      proxy.disabled = target.disabled;
      proxy.classList.toggle('hidden', target.classList.contains('hidden'));
    };
    const proxyObserver = new MutationObserver((records) => {
      records.forEach((record) => proxies.filter((proxy) => proxy.dataset.proxy === record.target.id).forEach(syncProxy));
    });
    proxies.forEach((proxy) => {
      const target = $(proxy.dataset.proxy);
      if (!target) return;
      proxyObserver.observe(target, { attributes: true, attributeFilter: ['disabled', 'class'] });
      syncProxy(proxy);
      proxy.addEventListener('click', () => { if (!target.disabled) target.click(); });
    });
    // 预览区快捷键提示：可关闭，按本机记忆。
    const keyHint = $('preview-key-hint');
    try { if (localStorage.getItem('eagle-semantic-key-hint') === 'off') keyHint?.classList.add('hidden'); } catch { /* 会话内显示 */ }
    $('preview-key-hint-close')?.addEventListener('click', () => {
      keyHint.classList.add('hidden');
      try { localStorage.setItem('eagle-semantic-key-hint', 'off'); } catch { /* 会话内隐藏 */ }
    });
    // 清空搜索：取消等待中的搜索，清掉搜索词与结果，回到引导页。
    $('btn-query-clear')?.addEventListener('click', () => {
      if (Search.isCancellable?.()) Search.cancel();
      if (Search.isBusy()) { toast('正在处理其他任务，请稍候', true); return; }
      $('query').value = '';
      toggleHistoryPanel(false);
      try { Search.restoreState(null); } catch (error) { toast(error.message, true); }
      $('query').focus();
    });
    Search.setSelectionHandler(updateSelectionActions);
    Search.setFolderExcludeHandler?.(excludePreviewFolders);
    $('btn-clear-selection').addEventListener('click', () => Search.clearSelection());
    document.addEventListener('search-busy', updateSelectionActions);
    $('btn-selection-tag').addEventListener('click', () => openOrganize('tag'));
    $('btn-selection-folder').addEventListener('click', () => openOrganize('folder'));
    $('btn-selection-exclude-folder').addEventListener('click', () => excludeSelectedFolder());
    $('btn-preview-tag').addEventListener('click', () => openOrganize('tag', previewMatches()));
    // 预览区「⋯」：预览区会裁剪溢出，菜单 fixed 定位贴在按钮下方（空间不足时翻到上方）。
    const previewMenus = [$('preview-more-menu'), $('continuation-menu'), $('preview-find-menu')].filter(Boolean);
    const closePreviewMenu = () => previewMenus.forEach((menu) => { menu.open = false; });
    document.addEventListener('preview-change', () => { closePreviewMenu(); updateSelectionActions(); });
    previewMenus.forEach((menu) => menu.addEventListener('toggle', () => {
      if (!menu.open) return;
      const content = menu.querySelector('.menu-content');
      const anchor = menu.querySelector('summary').getBoundingClientRect();
      const box = content.getBoundingClientRect();
      const below = anchor.bottom + 6;
      const top = below + box.height > window.innerHeight - 8 ? Math.max(8, anchor.top - 6 - box.height) : below;
      content.style.left = `${Math.max(8, Math.min(anchor.left, window.innerWidth - box.width - 8))}px`;
      content.style.top = `${top}px`;
    }));
    $('preview-panel').addEventListener('scroll', closePreviewMenu, { passive: true });
    $('inspector').addEventListener('scroll', closePreviewMenu, { passive: true });
    window.addEventListener('resize', closePreviewMenu);
    $('btn-preview-topic-add').addEventListener('click', async () => {
      try { await ManualAdd.openFor(previewMatches()); } catch (error) { toast(error.message, true); }
    });
    $('btn-preview-folder').addEventListener('click', () => openOrganize('folder', previewMatches()));
    const timelineName = () => Warehouse.getCurrentName() || Search.getLastQuery() || '语义搜索片段';
    $('btn-preview-timeline').addEventListener('click', () => TimelineExport.exportMatches(previewMatches(), timelineName()));
    $('btn-selection-timeline').addEventListener('click', () => {
      closeContextMenu();
      selectionMenu.open = false;
      TimelineExport.exportMatches(Search.getSelectedMatches() || [], timelineName());
    });
    $('btn-export-timeline-all').addEventListener('click', (event) => {
      event.target.closest('details').open = false;
      TimelineExport.exportMatches(Search.getAllMatches(), timelineName());
    });
    $('organize-form').addEventListener('submit', submitOrganize);
    $('organize-cancel').addEventListener('click', () => $('organize-dialog').close());
    $('organize-dialog').addEventListener('cancel', (event) => { if (organizing) event.preventDefault(); });
    $('btn-search').addEventListener('click', () => {
      if (Search.isCancellable?.()) { Search.cancel(); return; }
      doSearch();
    });
    $('query').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !$('btn-search').disabled && !Search.isBusy()) {
        toggleHistoryPanel(false);
        doSearch();
      } else if (e.key === 'ArrowDown' && !historyPanelVisible()) {
        toggleHistoryPanel(true);
      } else if (e.key === 'Escape' && historyPanelVisible()) {
        e.stopPropagation(); // 只关历史面板，不触发全局 Esc 收起预览
        toggleHistoryPanel(false);
      }
    });
    $('btn-history').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleHistoryPanel();
    });
    // 点击面板外任意处关闭历史下拉
    document.addEventListener('click', (e) => {
      if (historyPanelVisible()
          && !e.target.closest('.query-wrap')) {
        toggleHistoryPanel(false);
      }
    });
    $('threshold').addEventListener('input', () => {
      $('threshold-val').textContent = $('threshold').value;
      if (document.body.dataset.topic !== 'true' && document.body.dataset.page !== 'warehouse') {
        Search.setArchiveFilter({ ...Search.getArchiveFilter(), minScore: Number($('threshold').value) || null });
      }
    });
    $('btn-index-primary').addEventListener('click', () => startIndexing(indexMode));
    $('btn-index-menu-toggle').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleIndexModeMenu();
    });
    document.querySelectorAll('[data-index-mode]').forEach((option) => {
      option.addEventListener('click', () => selectIndexMode(option.dataset.indexMode));
    });
    $('btn-stop-index').addEventListener('click', stopIndexing);
    $('btn-restart-service').addEventListener('click', SettingsPanel.restartService);
    $('btn-rebuild-index').addEventListener('click', rebuildIndex);
    $('btn-view-log').addEventListener('click', SettingsPanel.viewServiceLog);
    $('btn-index-jobs').addEventListener('click', openIndexJobs);
    $('btn-refresh-library').addEventListener('click', async () => {
      try { Bridge.invalidateCache(); await Bridge.refreshPathMap(true); toast('素材缓存已刷新，下次搜索使用最新素材范围'); }
      catch (error) { toast(error.message, true); }
    });
    // 视图栏：排序 / 时长过滤 / 分组
    $('view-sort').addEventListener('change', () => Search.setView({ sortBy: $('view-sort').value }));
    $('view-min-dur').addEventListener('change', () => {
      try {
        const input = $('view-min-dur');
        if (!input.validity.valid) throw new Error('请输入有效的非负时长下限');
        Search.setView({ minDur: input.value === '' ? 0 : Number(input.value) });
      } catch (error) { $('view-min-dur').value = Search.getView().minDur; toast(error.message, true); }
    });
    $('view-grouped').addEventListener('change', () => {
      Search.setView({ grouped: $('view-grouped').checked });
    });
    $('btn-save-results').addEventListener('click', saveResults);
    $('btn-refine-results').addEventListener('click', openRefineSearch);
    $('refine-search-form').addEventListener('submit', doRefineSearch);
    $('refine-search-cancel').addEventListener('click', () => $('refine-search-dialog').close());
    $('refine-search-dialog').addEventListener('close', () => { refineSource = null; });
    $('refine-search-weight').addEventListener('input', () => {
      const weight = Number($('refine-search-weight').value);
      $('refine-search-old').textContent = 10 - weight;
      $('refine-search-new').textContent = weight;
    });
    $('result-refine-weight').addEventListener('input', () => {
      try { Search.setRefinementWeight(Number($('result-refine-weight').value)); }
      catch (error) { toast(error.message, true); }
    });
    document.addEventListener('search-context', () => {
      refineContextGeneration += 1;
      if ($('refine-search-dialog').open) $('refine-search-dialog').close();
      updateButtons();
    });
    $('btn-scope').addEventListener('click', () => openScopeDialog());
    $('topic-filter-scope').addEventListener('click', () => openScopeDialog(true));
    $('btn-scope-add-selected').addEventListener('click', addSelectedScopeFolders);
    $('btn-scope-apply').addEventListener('click', applyScopeDialog);
    $('btn-scope-cancel').addEventListener('click', () => $('scope-dialog').close());
    document.addEventListener('paste', handlePaste);
    $('btn-settings').addEventListener('click', openSettings);
    $('settings-form').addEventListener('submit', (event) => SettingsPanel.save(event));
    $('btn-recover-settings').addEventListener('click', (event) => SettingsPanel.save(event, true));
    $('btn-cancel-settings').addEventListener('click', () => $('settings-dialog').close());
    document.addEventListener('click', (e) => {
      if (!$('index-mode-menu').classList.contains('hidden')
          && !e.target.closest('#index-mode-picker')) {
        closeIndexModeMenu();
      }
    });
    document.addEventListener('search-busy', updateButtons);
    document.addEventListener('search-selection', updateButtons);
    document.addEventListener('frame-search-busy', updateButtons);
    document.addEventListener('shot-analysis-busy', updateButtons);
  }

  eagle.onPluginCreate((plugin) => {
    Config.init(plugin.path);
    ThumbDiskCache.init(require('path').join(plugin.path, 'cache', 'thumbnails'));
    Search.configureThumbnailCache(Config.get());
    Config.onError?.((message) => toast(message, true, 7000));
    if (Config.getLoadError?.()) toast(Config.getLoadError(), true, 10000);
    applyTheme();
    Search.bindDom();
    if (typeof EditProjects !== 'undefined') EditProjects.init(scopeController);
    if (typeof ShotTools !== 'undefined') ShotTools.init();
    MediaDrag.init({ toast });
    Warehouse.init({ toast, canSearch: () => serviceOnline && !Indexer.isRunning() });
    LayoutPanels.init();
    LibraryTools.init({ isServiceOnline: () => serviceOnline });
    ShotAnalysis.init({ canAnalyze: () => serviceOnline && !Indexer.isRunning() });
    wireEvents();
    FrameSearch.init({ toast,
      canSearch: () => serviceOnline && !Indexer.isRunning(),
      resolveScope: resolveSearchScope,
    });
    SettingsPanel.init({
      setServiceStatus,
      applied: () => {
        applyTheme();
        Search.configureThumbnailCache(Config.get());
        applyAutoIndexSetting();
      },
    });
    ExampleSearch.init({
      isServiceOnline: () => serviceOnline && !Indexer.isRunning(),
      resolveScope: async () => { hideResolvedIndexHintForSearch(); return resolveSearchScope(); },
      closeMenus: () => {
        const menu = $('result-selection-menu');
        const content = menu.querySelector('.menu-content');
        menu.open = false;
        content.classList.remove('result-context-menu');
        content.style.removeProperty('left');
        content.style.removeProperty('top');
      },
      afterSearch: () => updateButtons(),
    });
    EvalRecorder.init({ pluginPath: Config.pluginPath(), isServiceOnline: () => serviceOnline && !Indexer.isRunning() });
    initShortcuts();

    const cfg = Config.get();
    $('threshold').value = cfg.threshold;
    $('threshold-val').textContent = cfg.threshold;
    renderHistory();
    selectIndexMode('all');
    resetScopeIfLibraryChanged();
    updateScopeButton();

    // 服务和自动索引只在窗口打开期间运行，关闭后不再后台拉起。
    applyAutoIndexSetting();

    // 低频心跳：服务中途崩溃时状态灯及时变灰（此前只在开窗时检查，绿灯会一直挂着）
    setInterval(async () => {
      if (!pluginVisible) return;
      const ok = await Api.health();
      if (!pluginVisible) return;
      if (ok && !serviceOnline) {
        setServiceStatus('online', '搜索服务已连接');
      } else if (!ok && serviceOnline) {
        setServiceStatus('offline', '搜索服务已断开（可在设置里重启服务）');
      }
    }, 60000);
    pluginReady = true;
    if (windowShown) showPlugin();
  });

  function showPlugin() {
    windowShown = true;
    if (!pluginReady || pluginVisible) return;
    pluginVisible = true;
    WarehouseNavigation.save();
    resetScopeIfLibraryChanged();
    const scopeAtShow = scopeController.operation;
    Promise.resolve(WarehouseNavigation.show()).then(() => {
      if (!pluginVisible || scopeAtShow !== scopeController.operation) return;
      return applySessionScope(Config.get(), scopeContext(), () => pluginVisible, null, false);
    }).catch((error) => toast(`恢复搜索范围失败：${error.message}`, true));
    setServiceStatus('starting', '加载搜索服务…');
    Service.resume(setServiceStatus).then((ok) => {
      if (!pluginVisible || !ok) return;
      // 连接成功时 setServiceStatus 已触发覆盖查询。
      applyAutoIndexSetting();
    });
  }

  eagle.onPluginShow(showPlugin);
  // 首次开窗可能早于 onPluginShow 的注册，Eagle 在页面加载后还会派发 onPluginRun。
  eagle.onPluginRun(() => {
    if (!document.hidden) showPlugin();
  });
  function closePlugin({ unloading = false } = {}) {
    windowShown = false;
    try { if (typeof EditProjects !== 'undefined') EditProjects.flushSignals(); }
    catch (error) { console.warn('[EditProjects] 关闭时保存行为失败', error); }
    if (!pluginReady) return;
    pluginVisible = false;
    applyAutoIndexSetting();
    setServiceStatus('offline', '窗口已关闭，30秒内重开将保留模型');
    Service.suspend({ unloading }).catch((error) => console.warn('[Service] 关闭失败', error));
  }
  eagle.onPluginHide(() => closePlugin({ unloading: false }));
  eagle.onPluginBeforeExit(() => closePlugin({ unloading: true }));
  window.addEventListener('beforeunload', () => closePlugin({ unloading: true }));

  eagle.onThemeChanged(() => applyTheme());

  eagle.onLibraryChanged(() => {
    // 换库后：索引名、路径映射、结果全部失效
    location.reload();
  });
})();

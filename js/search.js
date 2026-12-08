/* 搜索 + 结果渲染（分批/分组/排序/过滤）+ 预览面板详情与键盘导航 + 勾选；媒体播放见 previewPlayer.js */
const Search = (() => {
  const CHUNK_SIZE = 60;        // 每批渲染的卡片数，滚动到底部续加（分组模式按组为粒度）
  const PREVIEW_LEAD_IN_FRAMES = 2; // 跳过切点前两帧，避免转场/解码黑帧闪现

  let lastMatches = [];
  let resultSession = null;
  let lastQuery = '';           // 最近一次查询，供保存主题使用
  let lastRecipe = null;
  let newKeys = new Set();
  let archiveTime = { mode: 'all' };
  let archiveFilter = { query: '', source: 'all', dedupFiles: true };
  let sessionScope = { library: '', paths: null };
  let inspirationScope = false;
  let fixedResultScope = false;
  function setInspirationScope(enabled) {
    if (inspirationScope === enabled) return;
    inspirationScope = enabled;
    document.dispatchEvent(new CustomEvent('result-scope-changed'));
  }
  function resultScopePaths() {
    return !inspirationScope && !fixedResultScope && sessionScope.library === eagle.library.path ? sessionScope.paths : null;
  }
  const filterDefaults = { query: '', source: 'all', tags: '', orientation: 'all', maxDur: null,
    membership: 'all', videoLimit: 0, queryHits: 0, dedupFiles: true };
  let topicMembership = null;
  let topicMembershipStatus = '主题归属…';
  const cardMatches = new WeakMap();
  const matchThumbnails = new WeakMap();
  let renderGeneration = 0;
  let busy = false;
  let requestGeneration = 0;
  let activeRequest = null;
  let activeUserSearch = false; // 等待中的请求是否为用户发起的新搜索（切换页面时可自动取消）
  let phase = '';
  function setPhase(value) {
    phase = value;
    if (el.searchPhase) el.searchPhase.textContent = value;
    // 搜索进行中空白区显示当前阶段（样式见 .results-pane.searching .empty-state）
    if (el.emptyState?.dataset) el.emptyState.dataset.phase = value || '正在搜索…';
  }
  function cancel() {
    if (!activeRequest) return;
    activeRequest.abort();
    activeUserSearch = false;
    if (hashBatch?.matches === lastMatches && phase === '正在核对文件副本…') hashBatch = null;
    activeRequest = null;
    requestGeneration += 1;
    const cancelledPhase = '已取消等待；服务端计算可能仍在继续';
    setPhase(cancelledPhase);
    setBusy(false);
    const clearTimer = setTimeout(() => { if (!activeRequest && phase === cancelledPhase) setPhase(''); }, 4000);
    clearTimer?.unref?.();
  }
  function setBusy(value) {
    busy = value;
    if (el.cancelSearch) el.cancelSearch.hidden = !activeRequest;
    // 仅真实搜索请求（可取消）显示进度条并淡化旧结果；打开主题等本地加载不显示
    el.resultsPane?.classList?.toggle('searching', !!(value && activeRequest));
    if (!value) refreshWelcome();
    document.dispatchEvent(new CustomEvent('search-busy'));
  }
  let selectedIdx = new Set();  // 勾选的结果下标（相对 lastMatches，视图变化不丢失）
  let selectionHandler = null;  // 勾选数量变化回调，由 plugin.js 注入
  let folderExcludeHandler = null; // 预览区文件夹排除回调，由 plugin.js 注入
  let folderExcludeDisabled = false;
  let folderRenderGeneration = 0;
  let selectionAnchor = null;  // 最近一次普通点击或单项勾选，作为 Shift 范围起点。

  // 视图状态（过滤→排序→分组，均不修改 lastMatches 本体）
  const view = { sortBy: 'sim', minDur: 0, grouped: false };
  let displayList = [];         // 视图变换后的原始下标序列
  let groups = [];              // 分组模式：[{name, idxs:[原始下标...]}]
  let flatPtr = 0;              // 平铺模式已渲染到 displayList 的位置
  let groupPtr = 0;             // 分组模式已渲染的组数
  let activePos = -1;           // 当前预览项在 displayList 中的位置（键盘导航用）
  let activeMatch = null;
  let sentinelObserver = null;

  const el = {};
  // 悬停与预览面板的媒体加载、停滞恢复、逐帧由 PreviewPlayer 负责，共用同一个 el。
  const player = PreviewPlayer.create(el, { previewStartFrame: (m) => previewStartFrame(m) });
  const { stopHoverPreview } = player;


  /* ---------- 悬停自动播放（小窗静音循环该片段，实现见 PreviewPlayer） ---------- */
  function startHoverPreview(box, m) {
    player.startHoverPreview(box, m, activeMatch === m);
  }

  function bindHover(box, m) {
    player.bindHover(box, m, (match) => activeMatch === match);
  }

  /* ---------- DOM 绑定 ---------- */
  function bindDom() {
    el.results = document.getElementById('results');
    el.emptyState = document.getElementById('empty-state');
    el.resultsPane = el.results?.closest?.('.results-pane') || null;
    el.previewPanel = document.getElementById('preview-panel');
    el.previewVideo = document.getElementById('preview-video');
    el.previewInfo = document.getElementById('preview-info');
    el.previewFolders = document.getElementById('preview-folders');
    el.btnRevealAll = document.getElementById('btn-reveal-all');
    el.btnClosePreview = document.getElementById('btn-close-preview');
    el.viewBar = document.getElementById('view-bar');
    el.resultCount = document.getElementById('result-count');
    el.timeline = document.getElementById('preview-timeline');
    el.previewTags = document.getElementById('preview-tags');
    el.localFilters = document.getElementById('topic-scene-filter');
    const searchButton = document.getElementById('btn-search');
    el.cancelSearch = document.createElement('button');
    el.cancelSearch.id = 'btn-cancel-search';
    el.cancelSearch.type = 'button';
    el.cancelSearch.textContent = '取消等待';
    el.cancelSearch.hidden = true;
    el.cancelSearch.addEventListener('click', cancel);
    el.searchPhase = document.createElement('span');
    el.searchPhase.id = 'search-phase';
    el.searchPhase.setAttribute('role', 'status');
    searchButton.parentNode.appendChild(el.cancelSearch);
    searchButton.parentNode.appendChild(el.searchPhase);
    el.previewStatus = document.createElement('div');
    el.previewStatus.id = 'preview-status';
    el.previewStatus.setAttribute('role', 'status');
    el.previewRetry = document.createElement('button');
    el.previewRetry.textContent = '重试预览';
    el.previewRetry.hidden = true;
    el.previewRetry.addEventListener('click', () => { if (activeMatch) openPreview(activeMatch); });
    document.getElementById('preview-feedback').appendChild(el.previewStatus);
    document.getElementById('preview-feedback').appendChild(el.previewRetry);

    el.btnClosePreview.addEventListener('click', closePreview);
    if (el.results?.addEventListener) bindGridKeyboard();
    // 颜色筛选状态由 ShotTools 切换 #color-menu.has-color，类名变化即刷新生效筛选胶囊
    const colorMenu = document.getElementById('color-menu');
    if (colorMenu && typeof MutationObserver !== 'undefined') {
      new MutationObserver(() => renderActiveFilters()).observe(colorMenu, { attributes: true, attributeFilter: ['class'] });
    }
    // 结果栏宽度不足时收起阈值/排序镜像（原控件仍在「筛选」「显示」菜单中），保持首屏紧凑
    const pane = el.results?.closest?.('.results-pane');
    if (pane && typeof ResizeObserver !== 'undefined') {
      new ResizeObserver(() => {
        pane.classList.toggle('compact-viewbar', pane.clientWidth < 760);
        pane.classList.toggle('medium-viewbar', pane.clientWidth >= 760 && pane.clientWidth < 1320);
      }).observe(pane);
    }
    const previewItem = () => {
      const item = activeMatch && Bridge.itemForPath(activeMatch.video_path);
      if (!item) Dom.toast('这个素材已不在当前 Eagle 库中', true);
      return item;
    };
    el.btnRevealAll.addEventListener('click', async () => {
      const item = previewItem();
      if (!item) return;
      try {
        await Bridge.revealInAll(item.id);
      } catch (e) {
        Dom.toast(`在全部中显示失败：${e.message || e}`, true);
      }
    });

    // 键盘：Esc 收起预览；预览打开时 ←/→ 切换上一个/下一个结果
    // 结果与预览的按键统一由 handleResultKeys 按优先级分发：弹窗 > 菜单 > 预览 > 结果网格。
    // 全局快捷键（Ctrl+K 等）仍由 Shortcuts 在捕获阶段处理，人工收录弹窗按键由 ManualAdd 处理。
    document.addEventListener('keydown', handleResultKeys);
  }

  // 用户切换页面或打开主题时，取消仍在等待的新搜索（不取消主题更新等后台任务）。
  function cancelUserSearch() {
    if (!(busy && activeRequest && activeUserSearch)) return false;
    cancel();
    return true;
  }

  function setSelectionHandler(fn) {
    selectionHandler = fn;
  }

  function setFolderExcludeHandler(fn) {
    folderExcludeHandler = fn;
  }

  function setFolderExcludeDisabled(disabled) {
    folderExcludeDisabled = !!disabled;
    el.previewFolders?.querySelectorAll('.folder-pill-exclude, .folder-exclude-all').forEach((btn) => {
      btn.disabled = folderExcludeDisabled;
    });
  }

  async function renderPreviewFolders(match) {
    const box = el.previewFolders;
    if (!box) return;
    const token = ++folderRenderGeneration;
    box.replaceChildren();
    if (!match) return;
    const item = Bridge.itemForPath(match.video_path);
    if (!item || (match.eagleItemId && item.id !== match.eagleItemId) || typeof Bridge.itemFolders !== 'function') {
      const empty = document.createElement('span');
      empty.className = 'preview-folder-empty';
      empty.textContent = '不在当前库中';
      box.appendChild(empty);
      return;
    }
    const library = eagle.library.path;
    let folders = [];
    let folderError = '';
    try {
      folders = await Bridge.itemFolders(item.id);
    } catch (error) {
      folderError = error.message || '读取文件夹失败';
    }
    if (token !== folderRenderGeneration || activeMatch !== match || library !== eagle.library.path) return;
    box.replaceChildren();
    if (!folders.length) {
      const empty = document.createElement('span');
      empty.className = 'preview-folder-empty';
      empty.textContent = folderError || '未归入文件夹';
      box.appendChild(empty);
      return;
    }
    folders.forEach((folder) => {
      const pill = document.createElement('span');
      pill.className = 'folder-pill';
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'folder-pill-open';
      openBtn.textContent = folder.name;
      openBtn.title = `在 Eagle 中打开文件夹「${folder.path}」并选中`;
      openBtn.addEventListener('click', async () => {
        try {
          await Bridge.locateInEagle([item.id], folder.id);
        } catch (e) {
          Dom.toast(`打开文件夹失败：${e.message || e}`, true);
        }
      });
      const excludeBtn = document.createElement('button');
      excludeBtn.type = 'button';
      excludeBtn.className = 'folder-pill-exclude';
      excludeBtn.textContent = '×';
      excludeBtn.disabled = folderExcludeDisabled;
      excludeBtn.setAttribute('aria-label', `排除文件夹 ${folder.name}`);
      excludeBtn.title = `从本次搜索范围排除「${folder.path}」及其子文件夹`;
      excludeBtn.addEventListener('click', () => {
        folderExcludeHandler?.([folder], item.id);
      });
      pill.appendChild(openBtn);
      pill.appendChild(excludeBtn);
      box.appendChild(pill);
    });
    if (folders.length > 1) {
      const allBtn = document.createElement('button');
      allBtn.type = 'button';
      allBtn.className = 'folder-exclude-all';
      allBtn.textContent = '排除全部';
      allBtn.disabled = folderExcludeDisabled;
      allBtn.title = `一次排除该素材所在的全部 ${folders.length} 个文件夹及其子文件夹`;
      allBtn.addEventListener('click', () => {
        folderExcludeHandler?.(folders, item.id);
      });
      box.appendChild(allBtn);
    }
  }

  /* ---------- 视图（排序/过滤/分组）---------- */
  function setView(partial) {
    if (partial.minDur !== undefined && (!Number.isFinite(partial.minDur) || partial.minDur < 0
        || (archiveFilter.maxDur != null && partial.minDur > archiveFilter.maxDur))) {
      throw new Error('片段时长下限须为非负数，且不能大于上限');
    }
    Object.assign(view, partial);
    if (lastMatches.length) render();
  }

  let hashBatch = null;
  function scheduleFileHashes(preIdxs = null) {
    if (!archiveFilter.dedupFiles || !lastMatches.length) { hashBatch = null; return; }
    const matches = lastMatches;
    const library = eagle.library.path;
    const idxs = Array.isArray(preIdxs) ? preIdxs : filterPreDedupIndices();
    const scopedMatches = [];
    const neededPaths = new Set();
    for (const i of idxs) {
      const m = matches[i];
      if (!m) continue;
      scopedMatches.push(m);
      const key = Bridge.normalizePath(m.video_path);
      if (key) neededPaths.add(key);
    }
    const sameBatch = hashBatch?.matches === matches && hashBatch.library === library;
    if (!neededPaths.size) {
      if (!sameBatch) hashBatch = { matches, library, hashes: new Map(), checkedPaths: new Set(), ready: Promise.resolve() };
      return;
    }
    if (sameBatch && hashBatch.checkedPaths) {
      let uncovered = false;
      for (const p of neededPaths) {
        if (!hashBatch.checkedPaths.has(p)) { uncovered = true; break; }
      }
      if (!uncovered) return;
    }
    const prevHashes = sameBatch && hashBatch.hashes ? new Map(hashBatch.hashes) : new Map();
    const checkedPaths = sameBatch && hashBatch.checkedPaths ? new Set(hashBatch.checkedPaths) : new Set();
    neededPaths.forEach((p) => checkedPaths.add(p));
    const batch = { matches, library, hashes: prevHashes, checkedPaths, ready: null };
    hashBatch = batch;
    const current = () => hashBatch === batch && lastMatches === matches && eagle.library.path === library;
    batch.ready = FileDedup.prepareFileHashes(scopedMatches, current).then((hashes) => {
      if (!current() || !hashes.size) return;
      hashes.forEach((value, key) => batch.hashes.set(key, value));
      const visible = new Set(displayList);
      const next = computeDisplayList();
      if (next.length === visible.size && next.every((i) => visible.has(i))) return;
      const position = view.grouped ? captureBrowsePosition() : null;
      render(true);
      if (position) void restoreBrowsePosition(position);
    }).catch((error) => console.warn('文件副本校验未完成', error));
  }

  function deduplicateSameFileMatches(idxs, fileHashes) {
    if (!fileHashes.size) return idxs;
    const best = idxs.slice().sort((a, b) => (lastMatches[b].similarity || 0) - (lastMatches[a].similarity || 0));
    const acceptedByHash = new Map();
    const keep = new Set();
    for (const i of best) {
      const match = lastMatches[i];
      const pathKey = Bridge.normalizePath(match.video_path);
      const hash = fileHashes.get(pathKey);
      if (!hash) {
        keep.add(i);
        continue;
      }
      const start = match.original_start_frame ?? match.start_frame;
      const end = match.original_end_frame ?? match.end_frame;
      const finite = Number.isFinite(start) && Number.isFinite(end);
      const accepted = acceptedByHash.get(hash) || [];
      const duplicate = accepted.some((entry) => entry.pathKey !== pathKey
        && (!finite || !entry.finite || (start <= entry.end && entry.start <= end)));
      if (duplicate) continue;
      keep.add(i);
      accepted.push({ pathKey, start, end, finite });
      acceptedByHash.set(hash, accepted);
    }
    return idxs.filter((i) => keep.has(i));
  }

  function filterPreDedupIndices({ ignoreScope = false, ignoreMinDur = false, ignoreMinAesthetic = false } = {}) {
    let idxs = lastMatches.map((_, i) => i);
    if (archiveTime.mode !== 'all') {
      const allowed = new Set(SearchRecipe.filterMatches(lastMatches, archiveTime,
        (match) => Bridge.itemForPath(match.video_path)));
      idxs = idxs.filter((i) => allowed.has(lastMatches[i]));
    }
    if (!ignoreMinDur && view.minDur > 0) {
      idxs = idxs.filter((i) => (lastMatches[i].duration_seconds || 0) >= view.minDur);
    }
    if (!ignoreMinAesthetic && archiveFilter.minAesthetic != null) idxs = idxs.filter((i) =>
      !Number.isFinite(lastMatches[i].aesthetic_score) || lastMatches[i].aesthetic_score >= archiveFilter.minAesthetic);
    const nameQuery = archiveFilter.query.trim().toLocaleLowerCase();
    if (archiveFilter.minScore != null) {
      idxs = idxs.filter((i) => Number.isFinite(lastMatches[i].similarity) && lastMatches[i].similarity >= archiveFilter.minScore);
    }
    const paths = ignoreScope ? null : resultScopePaths();
    if (paths != null) {
      idxs = idxs.filter((i) => paths.has(Bridge.normalizePath(lastMatches[i].video_path)));
    }
    if (nameQuery) idxs = idxs.filter((i) => String(lastMatches[i].video_name || '').toLocaleLowerCase().includes(nameQuery));
    if (archiveFilter.source !== 'all') {
      idxs = idxs.filter((i) => !!lastMatches[i].manualScore === (archiveFilter.source === 'manual'));
    }
    const tags = String(archiveFilter.tags || '').split(/[,，]/).map((tag) => tag.trim().toLocaleLowerCase()).filter(Boolean);
    const orientation = archiveFilter.orientation || 'all';
    if (tags.length || orientation !== 'all' || archiveFilter.maxDur != null) {
      idxs = idxs.filter((i) => {
        const match = lastMatches[i];
        const item = Bridge.itemForPath(match.video_path);
        const itemTags = new Set((item?.tags || []).map((tag) => String(tag).toLocaleLowerCase()));
        if (tags.some((tag) => !itemTags.has(tag))) return false;
        const width = Number(item?.width); const height = Number(item?.height);
        const shape = width > 0 && height > 0 && Number.isFinite(width) && Number.isFinite(height)
          ? width > height ? 'landscape' : width < height ? 'portrait' : 'square' : 'unknown';
        return (orientation === 'all' || shape === orientation)
          && (archiveFilter.maxDur == null || (Number.isFinite(match.duration_seconds) && match.duration_seconds <= archiveFilter.maxDur));
      });
    }
    if (archiveFilter.membership && archiveFilter.membership !== 'all') {
      idxs = topicMembership ? idxs.filter((i) =>
        Boolean(topicMembership(lastMatches[i])?.length) === (archiveFilter.membership === 'collected')) : [];
    }
    if (archiveFilter.queryHits > 0) idxs = idxs.filter((i) => {
      const queries = lastMatches[i].matched_queries;
      return Array.isArray(queries) && queries.length >= archiveFilter.queryHits;
    });
    return idxs;
  }

  function computeDisplayList({ ignoreScope = false, ignoreMinDur = false, ignoreMinAesthetic = false, preIdxs = null } = {}) {
    let idxs = Array.isArray(preIdxs) ? preIdxs.slice()
      : filterPreDedupIndices({ ignoreScope, ignoreMinDur, ignoreMinAesthetic });
    let dedupHashes = null;
    if (archiveFilter.dedupFiles) {
      dedupHashes = hashBatch?.matches === lastMatches ? hashBatch.hashes : new Map();
      idxs = deduplicateSameFileMatches(idxs, dedupHashes);
    }
    if (archiveFilter.videoLimit > 0) {
      const counts = new Map();
      const best = idxs.slice().sort((a, b) => (lastMatches[b].similarity || 0) - (lastMatches[a].similarity || 0));
      const keep = new Set(best.filter((i) => {
        const match = lastMatches[i];
        const pathKey = Bridge.normalizePath(match.video_path);
        const key = (dedupHashes && dedupHashes.get(pathKey))
          || match.eagleItemId || Bridge.itemForPath(match.video_path)?.id || pathKey;
        const count = counts.get(key) || 0;
        counts.set(key, count + 1);
        return count < archiveFilter.videoLimit;
      }));
      idxs = idxs.filter((i) => keep.has(i));
    }
    const cmp = {
      aesthetic: (a, b) => (lastMatches[b].aesthetic_score ?? -1) - (lastMatches[a].aesthetic_score ?? -1),
      continuation: (a, b) => (lastMatches[a].continuation_rank ?? Infinity) - (lastMatches[b].continuation_rank ?? Infinity),
      sim: (a, b) => (lastMatches[b].similarity || 0) - (lastMatches[a].similarity || 0)
        || Number(lastMatches[b].manualScore?.mode === 'top') - Number(lastMatches[a].manualScore?.mode === 'top'),
      dur: (a, b) => (lastMatches[b].duration_seconds || 0) - (lastMatches[a].duration_seconds || 0),
      name: (a, b) => String(lastMatches[a].video_name).localeCompare(String(lastMatches[b].video_name), 'zh')
        || lastMatches[a].start_frame - lastMatches[b].start_frame,
    }[view.sortBy] || null;
    if (cmp) idxs.sort(cmp);
    return typeof ShotTools === 'undefined' ? idxs : ShotTools.order(idxs, lastMatches);
  }

  /* 运镜/景别快捷筛选：只列当前完整结果中素材已有的 analyze_shot 标签，点击切换标签筛选条件。 */
  const SHOT_TAG_PREFIXES = ['运镜:', '景别:'];
  function renderShotTagChips() {
    const box = document.getElementById('result-tag-chips');
    if (!box) return;
    const counts = new Map();
    const seenVideos = new Set();
    lastMatches.forEach((match) => {
      const key = Bridge.normalizePath(match.video_path);
      if (seenVideos.has(key)) return;
      seenVideos.add(key);
      (Bridge.itemForPath(match.video_path)?.tags || []).forEach((tag) => {
        tag = String(tag);
        if (SHOT_TAG_PREFIXES.some((prefix) => tag.startsWith(prefix))) counts.set(tag, (counts.get(tag) || 0) + 1);
      });
    });
    const active = new Set(String(archiveFilter.tags || '').split(/[,，]/)
      .map((tag) => tag.trim().toLocaleLowerCase()).filter(Boolean));
    const tags = [...counts.keys()].sort((a, b) => a.localeCompare(b, 'zh'));
    box.classList.toggle('hidden', !tags.length);
    box.replaceChildren(...tags.map((tag) => Dom.h('button', {
      type: 'button', className: 'tag-chip', dataset: { tag },
      attrs: { 'aria-pressed': String(active.has(tag.toLocaleLowerCase())) },
      title: `${counts.get(tag)} 个视频带此标签，点击切换`,
    }, `${tag.replace(/^(运镜|景别):/, '')} ${counts.get(tag)}`)));
  }

  function computeGroups() {
    const map = new Map(); // normalizedPath -> group
    const list = [];
    displayList.forEach((i) => {
      const key = Bridge.normalizePath(lastMatches[i].video_path);
      let g = map.get(key);
      if (!g) {
        g = { name: lastMatches[i].video_name, idxs: [] };
        map.set(key, g);
        list.push(g);
      }
      g.idxs.push(i);
    });
    return list;
  }

  /* ---------- 检索 ---------- */
  async function findLibraryIndexes(modelName = Config.get().modelName, options = {}) {
    const identity = options.batch?.identity ?? await Bridge.resolveLibraryIdentity();
    if (!identity?.id || !identity.index_name) throw new Error('素材库身份不完整，请升级或重启搜索服务');
    const indexes = options.batch?.indexes ?? await Api.listIndexes(identity.id);
    const matching = indexes.filter((ix) => ix.model === modelName
      && ix.name === `${identity.index_name}_${modelName}.lance`);
    const paths = matching.map((ix) => ix.path);
    return options.withRevisions ? { paths, revisions: matching.map((ix) => ix.revision ?? null) } : paths;
  }

  /* scopeSet 非空时只保留路径在集合内的结果（限定选中文件夹搜索） */
  function applyScope(matches, scopeSet) {
    if (!scopeSet) return matches;
    return matches.filter((m) => scopeSet.has(Bridge.normalizePath(m.video_path)));
  }

  function finishSearch(resp, query, recipe, filters) {
    if (!resp.ok || !resp.data || !resp.data.success) {
      const msg = (resp.data && resp.data.error) || `搜索失败（HTTP ${resp.status}）`;
      return { ok: false, message: msg };
    }
    lastQuery = query;
    if (recipe.payload?.composition) {
      view.sortBy = 'sim';
      view.grouped = false;
      document.getElementById('view-grouped').checked = false;
      document.getElementById('view-sort').value = 'sim';
    }
    if (recipe.payload?.continuation_review) {
      view.sortBy = 'continuation';
      document.getElementById('view-sort').value = 'continuation';
    } else if (view.sortBy === 'continuation') {
      view.sortBy = 'sim';
      document.getElementById('view-sort').value = 'sim';
    }
    if (recipe.refinement) {
      view.sortBy = 'sim';
      document.getElementById('view-sort').value = 'sim';
    }
    lastMatches = identifyMatches(resp.data.matches || []);
    fixedResultScope = !!recipe.wholeLibraryOnce;
    setInspirationScope(false);
    resultSession = Symbol();
    archiveTime = SearchRecipe.clone(filters.time);
    archiveFilter = { ...filters.filter };
    lastRecipe = recipe;
    newKeys.clear();
    selectedIdx.clear(); // 勾选下标相对上一轮结果，跨搜索保留会让批量操作命中错误素材
    syncThresholdRange();
    render();
    document.dispatchEvent(new CustomEvent('search-completed'));
    return { ok: true, count: displayList.length, extra: resp.data };
  }

  async function prepare(modelName, batch) {
    const indices = await findLibraryIndexes(modelName, { withRevisions: true, batch });
    if (indices.paths.length === 0) return null;
    const pathMap = batch?.pathMap ?? await Bridge.refreshPathMap();
    return { ...indices, pathMap };
  }

  const NO_INDEX = { ok: false, message: '当前素材库还没有索引，请先点击「索引整个库」' };

  function identifyMatches(matches, pathMap) {
    return matches.flatMap((match) => {
      const item = pathMap ? pathMap.get(Bridge.normalizePath(match.video_path)) : Bridge.itemForPath(match.video_path);
      if (!item || (match.eagleItemId && match.eagleItemId !== item.id)) return [];
      return [{ ...match, eagleItemId: item.id }];
    });
  }

  function refinementCandidates(refinement, pathMap) {
    if (!Array.isArray(refinement.scenes) || !Number.isFinite(refinement.weight)
        || refinement.weight < 0 || refinement.weight > 10) throw new Error('继续搜索的候选或权重无效');
    const byId = new Map([...pathMap.values()].map((item) => [item.id, item]));
    return refinement.scenes.flatMap((scene) => {
      if (typeof scene.video_path !== 'string' || !Number.isFinite(scene.similarity)
          || !Number.isInteger(scene.start_frame) || scene.start_frame < 0
          || !Number.isInteger(scene.end_frame) || scene.end_frame < scene.start_frame) {
        throw new Error('继续搜索的候选镜头无效，请从原结果重新搜索');
      }
      const item = scene.eagleItemId ? byId.get(scene.eagleItemId) : pathMap.get(Bridge.normalizePath(scene.video_path));
      if (!item) return [];
      return [{ ...scene, video_path: item.filePath }];
    });
  }

  function weightedScore(previous, current, weight) {
    if (weight === 0) return previous;
    if (weight === 10) return current;
    return (previous * (10 - weight) + current * weight) / 10;
  }

  function applyRefinement(matches, scenes, weight) {
    const find = ArchiveStore.sceneLookup(scenes);
    return identifyMatches(matches).flatMap((match) => {
      const index = find(match);
      if (index === undefined) return [];
      const previous = scenes[index].similarity;
      const current = match.similarity;
      if (!Number.isFinite(current)) throw new Error('搜索服务返回了无效分数');
      return [{ ...match, similarity: weightedScore(previous, current, weight),
        refinementScore: { previous, current } }];
    });
  }

  async function requestRecipe(recipe, context, signal, { quiet = false, refreshCache = false, batch, omitResultGroups = false, archiveRequest } = {}) {
    const phaseOf = quiet ? () => {} : setPhase;
    const snapshot = await prepare(recipe.config.modelName, batch);
    if (signal?.aborted) { const error = new Error('已取消等待'); error.name = 'AbortError'; throw error; }
    if (!snapshot) throw new Error(NO_INDEX.message);
    const indices = snapshot.paths;
    if (SearchRecipe.normalize(recipe.library) !== SearchRecipe.normalize(eagle.library.path)) {
      throw new Error('素材库已切换，请重新搜索');
    }
    const scenes = recipe.refinement ? refinementCandidates(recipe.refinement, snapshot.pathMap) : null;
    if (scenes) {
      const paths = new Set(scenes.map((scene) => Bridge.normalizePath(scene.video_path)));
      context = { ...context, paths: new Set([...paths].filter((path) => context.paths == null || context.paths.has(path))) };
    }
    if (context.paths && context.paths.size === 0) {
      return { ok: true, data: { success: true, matches: [] } };
    }

    const payload = context.payload || recipe.payload;
    const requestOptions = { signal, archiveRequest: scenes || payload?.composition ? undefined : archiveRequest };
    const cfg = SearchRecipe.options(recipe.config);
    // 加权前保留新词的完整分数，不能先按新词阈值丢掉上一轮的高分镜头。
    if (scenes) cfg.threshold = 0;
    const jevHealth = recipe.kind === 'text' && cfg.jevRerank ? (batch?.health ?? await Api.healthInfo()) : null;
    const jevModel = jevHealth?.capabilities?.jev_model_path || jevHealth?.capabilities?.jev_model;
    const cacheParams = !batch && {
      jevModel,
      kind: recipe.kind, query: recipe.query, payload, config: cfg,
      library: recipe.library, indexNames: indices,
      indexRevisions: snapshot.revisions,
      service: typeof Config.baseUrl === 'function' ? Config.baseUrl() : '',
      allowedVideoPaths: context.paths == null ? null : Array.from(context.paths),
    };
    // 旧服务没有索引版本时仍可搜索，但不可把同路径误当作未更新。
    const canCache = !batch && (!jevHealth || jevHealth.capabilities?.jev_rerank) && !payload?.continuation_review && snapshot.revisions.every((revision) => typeof revision === 'string' && revision.length > 0);
    let resp;
    if (canCache && !refreshCache && typeof SearchCache !== 'undefined') {
      const cached = SearchCache.get(cacheParams);
      if (cached) {
        console.log('[搜索缓存] 命中缓存，跳过请求');
        phaseOf('从缓存加载结果…');
        resp = { ok: true, fromCache: true, data: { success: true, matches: cached } };
      }
    }

    if (!resp) {
      phaseOf('等待服务返回结果…');
      if (recipe.kind === 'visual') {
        resp = await Api.searchVisual(payload, indices, cfg.visualThreshold, context.paths, cfg, requestOptions);
      } else if (recipe.kind === 'hybrid') {
        resp = await Api.searchHybrid(recipe.query, payload, indices, cfg.threshold, context.paths, cfg, requestOptions);
      } else if (recipe.kind === 'feedback') {
        resp = await Api.searchFeedback(payload.feedback, indices, context.paths, cfg, requestOptions);
      } else if (recipe.kind === 'sequence') {
        resp = await Api.searchSequence(payload.sequence, indices, cfg.threshold, context.paths, cfg, requestOptions);
      } else {
        resp = await Api.search(recipe.query, indices, cfg.threshold, context.paths, cfg,
          { ...requestOptions, jevHealth, aiPlan: payload?.aiPlan || null, omitResultGroups: omitResultGroups || !!batch });
      }

      // 缓存原始新词分数；候选镜头交集与权重在命中缓存后也要重新计算。
      if (canCache && !signal?.aborted && typeof SearchCache !== 'undefined' && resp.ok && resp.data?.success && resp.data?.matches) {
        SearchCache.set(cacheParams, resp.data.matches);
        console.log('[搜索缓存] 已缓存结果');
      }
    }
    if (payload?.composition && resp.ok && resp.data?.success && typeof ShotTools !== 'undefined') {
      const matches = await ShotTools.composition(resp.data.matches || [], payload, signal);
      resp = { ...resp, data: { ...resp.data, matches } };
    }
    if (scenes && resp.ok && resp.data?.success) {
      const matches = applyRefinement(resp.data.matches || [], scenes, recipe.refinement.weight)
        .filter((match) => match.similarity >= (recipe.config.threshold ?? 0));
      return { ...resp, jevModel, data: { ...resp.data, matches } };
    }

    return { ...resp, jevModel };
  }

  async function runCaptured(kind, query, payload, context, threshold, refinement = null) {
    if (busy) return { ok: false, message: '已有搜索正在进行，请稍候' };
    const generation = ++requestGeneration;
    const controller = new AbortController();
    activeRequest = controller;
    activeUserSearch = true;
    setBusy(true);
    setPhase('准备搜索范围…');
    try {
      const recipe = SearchRecipe.capture(kind, query, payload, context, threshold);
      if (refinement) recipe.refinement = refinement;
      const standalone = document.body.dataset.topic !== 'true';
      const filters = { time: context.time || { mode: 'all' },
        filter: { ...(standalone && !refinement ? archiveFilter : { query: '', source: 'all', dedupFiles: true }),
          minScore: kind === 'text' ? recipe.config.threshold || null : null } };
      if (standalone && !refinement) {
        archiveTime = SearchRecipe.clone(filters.time);
        archiveFilter = { ...filters.filter };
      }
      // 新搜索保留全库候选；显示条件不进入请求和缓存键，主题更新仍按原 recipe 重放。
      const request = { ...recipe, config: { ...recipe.config, ...(kind === 'text' ? { threshold: 0 } : {}) } };
      const started = Date.now();
      const project = typeof EditProjects !== 'undefined' ? EditProjects.identity() : null;
      const scoped = payload?.composition || project;
      const resp = await requestRecipe(request, { ...context, paths: scoped ? context.paths : null }, controller.signal);
      const latencyMs = Date.now() - started;
      // 归属读取失败不作废搜索结果；列表显示读取状态，可在筛选菜单中重试。
      if (archiveFilter.membership && archiveFilter.membership !== 'all') {
        await TopicRelations.ensure().catch((error) => { if (error.name !== 'AbortError') Dom.toast(error.message, true); });
      }
      if (generation !== requestGeneration) return { ok: false, cancelled: true, stale: true };
      if (SearchRecipe.normalize(recipe.library) !== SearchRecipe.normalize(eagle.library.path)) {
        throw new Error('素材库已切换，已忽略旧搜索结果');
      }
      setPhase('渲染结果…');
      const result = finishSearch(resp, query, recipe, standalone && !refinement ? { time: archiveTime, filter: archiveFilter } : filters);
      const firstBatchMs = Date.now() - started;
      if (result.ok && hashBatch?.ready) {
        const mustWait = !!(typeof Config !== 'undefined' && Config.get?.().evalMode);
        setPhase('正在核对文件副本…');
        if (mustWait) {
          await hashBatch.ready;
        } else {
          // 非评测模式下最多等待 1.5s，超时即解除界面锁定，后台继续完成副本核对并静默刷新。
          let timer = null;
          await Promise.race([
            hashBatch.ready,
            new Promise((resolve) => { timer = setTimeout(resolve, 1500); }),
          ]);
          if (timer) clearTimeout(timer);
        }
        if (generation !== requestGeneration || SearchRecipe.normalize(recipe.library) !== SearchRecipe.normalize(eagle.library.path)) {
          return { ok: false, cancelled: true, stale: true };
        }
        result.count = displayList.length;
      }
      if (result.ok && typeof CustomEvent === 'function') {
        document.dispatchEvent?.(new CustomEvent('search-complete', { detail: {
          recipe: SearchRecipe.clone(recipe), project, latencyMs, fromCache: !!resp.fromCache,
          timings: { ...resp.data?.timings, firstBatchMs, renderAfterResponseMs: firstBatchMs - latencyMs }, jevModel: resp.jevModel, library: recipe.library } }));
      }
      return result;
    } catch (error) {
      if (generation !== requestGeneration || error.name === 'AbortError') return { ok: false, cancelled: true, stale: generation !== requestGeneration };
      throw error;
    } finally {
      if (generation === requestGeneration) { activeRequest = null; activeUserSearch = false; setPhase(''); setBusy(false); }
    }
  }

  // aiPlan：搜索前确认的 AI 改写计划，存入 recipe.payload，主题更新时按同一计划重放。
  function run(query, threshold, context, aiPlan = null) {
    return runCaptured('text', query, aiPlan ? { aiPlan } : null, context, threshold);
  }

  async function refine(query, threshold, context, source, weight) {
    if (SearchRecipe.normalize(source.library) !== SearchRecipe.normalize(eagle.library.path)) {
      throw new Error('素材库已切换，请重新打开原结果');
    }
    if (!source.matches.length) throw new Error('当前筛选下没有可继续搜索的镜头');
    const scenes = source.matches.map((match) => ({ video_path: match.video_path,
      eagleItemId: match.eagleItemId || Bridge.itemForPath(match.video_path)?.id,
      start_frame: match.original_start_frame ?? match.start_frame,
      end_frame: match.original_end_frame ?? match.end_frame, similarity: match.similarity }));
    return runCaptured('text', query, null, { ...context,
      config: { ...context.config, modelName: source.modelName || context.config.modelName } }, threshold,
    { label: source.label, scenes, weight });
  }

  function setRefinementWeight(weight) {
    if (busy) throw new Error('搜索中暂不能调整权重');
    if (!lastRecipe?.refinement) return;
    if (!Number.isFinite(weight) || weight < 0 || weight > 10) throw new Error('权重应为 0～10');
    lastMatches = lastMatches.map((match) => {
      if (!match.refinementScore || match.manualScore) return match;
      const { previous, current } = match.refinementScore;
      if (!Number.isFinite(previous) || !Number.isFinite(current)) throw new Error('已存镜头的权重分数无效，请更新主题后再调整');
      return { ...match, similarity: weightedScore(previous, current, weight) };
    });
    lastRecipe = { ...lastRecipe, refinement: { ...lastRecipe.refinement, weight } };
    render();
  }

  function runVisual(payload, context, label = '') {
    return runCaptured('visual', label || '视觉搜索', payload, context);
  }

  function runFrameText(query, payload, context, threshold) {
    return runCaptured('text', query, payload, context, threshold);
  }

  /* 混合检索：文本提示词 × 视觉片段 融合（生成提示词搜索用） */
  function runHybrid(query, payload, context, textThreshold = null) {
    return runCaptured('hybrid', query, payload, context, textThreshold);
  }

  /* 正负样本反馈：examples = { positives, negatives, negativeWeight }，片段用原始帧边界与素材 ID 固定。 */
  function exampleFromMatch(match) {
    return { video_path: match.video_path,
      itemId: match.eagleItemId || Bridge.itemForPath(match.video_path)?.id || null,
      start_frame: match.original_start_frame ?? match.start_frame,
      end_frame: match.original_end_frame ?? match.end_frame };
  }

  function runFeedback(examples, context, label) {
    if (!examples.positives?.length) throw new Error('至少需要一个正例片段');
    if (examples.positives.length > 50 || (examples.negatives?.length || 0) > 50) throw new Error('正例、负例各最多 50 个片段');
    return runCaptured('feedback', label, { feedback: examples }, context);
  }

  /* 时序组合：sequence = { steps: [2～4 个文本], maxGap: 秒 }；每步阈值由服务端按当前阈值过滤。 */
  function runSequence(sequence, context, threshold) {
    return runCaptured('sequence', sequence.steps.join(' → '), { sequence }, context, threshold);
  }

  /* 仓库更新只返回候选；持久化成功后才改变当前显示。 */
  async function replay(recipe, { refreshCache = false, batch, archiveRequest } = {}) {
    if (busy) throw new Error('已有搜索正在进行，请稍候');
    const generation = ++requestGeneration;
    const controller = new AbortController();
    activeRequest = controller;
    setBusy(true);
    setPhase('准备更新范围…');
    try {
      const context = await SearchRecipe.resolve(recipe, batch);
      const request = refreshCache && recipe.kind === 'text'
        ? { ...recipe, config: { ...recipe.config, threshold: 0 } } : recipe;
      const resp = await requestRecipe(request, context, controller.signal, { refreshCache, batch, archiveRequest });
      if (generation !== requestGeneration || controller.signal.aborted) {
        const error = new Error('已取消更新等待'); error.name = 'AbortError'; throw error;
      }
      if (SearchRecipe.normalize(recipe.library) !== SearchRecipe.normalize(eagle.library.path)) {
        throw new Error('素材库已切换，已忽略旧更新结果');
      }
      if (archiveRequest && resp.ok && resp.data?.archiveResponse) return { archiveResponse: true };
      if (!resp.ok || !resp.data?.success) throw new Error(resp.data?.error || '更新搜索失败');
      return { matches: identifyMatches(applyScope(resp.data.matches || [], context.paths), batch?.pathMap),
        missingDates: context.missingDates };
    } finally {
      if (generation === requestGeneration) { activeRequest = null; setPhase(''); setBusy(false); }
    }
  }

  async function prepareBatch() {
    const library = eagle.library.path;
    const [identity, videos, health] = await Promise.all([
      Bridge.resolveLibraryIdentity(), Bridge.collectBatchVideos(), Api.healthInfo().catch(() => null),
    ]);
    const indexes = await Api.listIndexes(identity.id);
    if (SearchRecipe.normalize(library) !== SearchRecipe.normalize(eagle.library.path)) {
      throw new Error('素材库已切换，请重新更新');
    }
    const pathMap = new Map(videos.map((item) => [Bridge.normalizePath(item.filePath), item]));
    return { identity, indexes, pathMap, videos, health, now: new Date(), folderPaths: new Map(), scopes: new Map() };
  }

  async function replayBatch(entries, batch, signal, { consume, consumeCompact, writer }) {
    if (!batch.health?.capabilities?.batch_search) return;
    const groups = new Map();
    for (const { entry, recipe } of entries) {
      const cfg = recipe.config;
      if (recipe.kind !== 'text' || recipe.refinement || cfg.jevRerank || cfg.miniRerank
          || recipe.payload?.composition) continue;
      if (!groups.has(cfg.modelName)) groups.set(cfg.modelName, []);
      groups.get(cfg.modelName).push({ entry, recipe });
    }
    for (const [model, group] of groups) {
      if (signal.aborted) break;
      const snapshot = await prepare(model, batch);
      if (!snapshot) continue;
      const contexts = new Map();
      const items = [];
      for (const { entry, recipe } of group) {
        if (signal.aborted) return;
        try {
          const context = await SearchRecipe.resolve(recipe, batch);
          if (context.paths?.size === 0) {
            await consume(entry, recipe, []);
            continue;
          }
          contexts.set(entry.id, context.paths);
          const cfg = recipe.config;
          items.push({ id: entry.id, query: recipe.query, threshold: cfg.threshold,
            ai_search_enabled: !!cfg.aiEnhance, bilingual_search: !!cfg.aiEnhance, ai_enhance: !!cfg.aiExpand,
            ai_mode: cfg.aiMode || 'balanced',
            ...(context.payload?.aiPlan ? { precomputed_plan: context.payload.aiPlan } : {}),
            ...(context.paths ? { allowed_video_paths: context.paths } : {}) });
        } catch (error) {
          if (error.name === 'AbortError') throw error;
          // The regular replay reports this theme's scope validation error.
        }
      }
      for (let first = 0; first < items.length && !signal.aborted; first += 64) {
        const requests = items.slice(first, first + 64);
        const scopes = [...new Set(requests.map(({ id }) => contexts.get(id)).filter(Boolean))];
        let results;
        try {
          const response = await Api.searchBatch(snapshot.paths, requests, { signal, archiveRequest: writer.request });
          if (signal.aborted || !response.ok || !response.data?.archiveResponse) continue;
          results = new Set(await writer.setCompactFile());
        }
        catch (error) {
          if (signal.aborted || error.name === 'AbortError') throw error;
          continue;
        }
        try {
          const byId = new Map(group.map((target) => [target.entry.id, target]));
          for (const request of requests) {
            if (signal.aborted) return;
            if (!results.has(request.id)) continue;
            const { entry, recipe } = byId.get(request.id);
            await consumeCompact(entry, recipe, scopes.indexOf(contexts.get(entry.id)));
          }
        } finally {
          await writer.setCompact(null, []);
        }
      }
    }
  }

  /* 新素材探测：按主题已存条件只在 candidatePaths（新加入的视频）内重放，只返回候选，不改变显示或写入主题。 */
  async function probe(recipe, candidatePaths, { signal: backgroundSignal } = {}) {
    if (busy) throw new Error('已有搜索正在进行，请稍候');
    // 后台探测：不占用搜索忙碌状态、不显示阶段文字，用户开始任何搜索时由调用方中止。
    if (backgroundSignal) {
      const context = await SearchRecipe.resolve(recipe);
      const paths = new Set([...candidatePaths].filter((path) => context.paths == null || context.paths.has(path)));
      if (!paths.size) return { matches: [], candidates: 0 };
      const resp = await requestRecipe(recipe, { ...context, paths }, backgroundSignal, { quiet: true, omitResultGroups: true });
      if (backgroundSignal.aborted) { const error = new Error('已取消检查'); error.name = 'AbortError'; throw error; }
      if (!resp.ok || !resp.data?.success) throw new Error(resp.data?.error || '搜索失败');
      return { matches: identifyMatches(applyScope(resp.data.matches || [], paths)), candidates: paths.size };
    }
    const generation = ++requestGeneration;
    const controller = new AbortController();
    activeRequest = controller;
    setBusy(true);
    try {
      const context = await SearchRecipe.resolve(recipe);
      const paths = new Set([...candidatePaths].filter((path) => context.paths == null || context.paths.has(path)));
      if (!paths.size) return { matches: [], candidates: 0 };
      const resp = await requestRecipe(recipe, { ...context, paths }, controller.signal, { omitResultGroups: true });
      if (generation !== requestGeneration || controller.signal.aborted) {
        const error = new Error('已取消检查'); error.name = 'AbortError'; throw error;
      }
      if (!resp.ok || !resp.data?.success) throw new Error(resp.data?.error || '搜索失败');
      return { matches: identifyMatches(applyScope(resp.data.matches || [], paths)), candidates: paths.size };
    } finally {
      if (generation === requestGeneration) { activeRequest = null; setPhase(''); setBusy(false); }
    }
  }

  /* ---------- 渲染 ---------- */
  /* 文件名等外部字符串进 innerHTML 前必须转义：本页面可 require Node 模块，
     一个精心构造的文件名足以变成任意代码执行 */
  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  function fmtTime(t) {
    return String(t || '').replace(/\.\d+$/, '');
  }

  /* 视频头几帧可能是黑场/解码异常，缩略图从第 3 帧开始取（不超过场景尾帧） */
  function thumbFrame(m) {
    if (Number.isInteger(m.palette_preview_frame) && m.palette_preview_frame>=0) return m.palette_preview_frame;
    return Math.min(Math.max(m.start_frame, 3), m.end_frame);
  }

  function previewStartFrame(m) {
    return Math.min(m.start_frame + PREVIEW_LEAD_IN_FRAMES, m.end_frame);
  }

  function notifySelection() {
    selectionHandler?.(selectedIdx.size, lastMatches.length);
    document.dispatchEvent(new CustomEvent('search-selection'));
  }

  function setCardSelection(idx, checked, card, pick) {
    selectionAnchor = idx;
    if (checked) selectedIdx.add(idx);
    else selectedIdx.delete(idx);
    pick.checked = checked;
    card.classList.toggle('selected', checked);
    notifySelection();
  }

  function selectRange(idx) {
    const end = displayList.indexOf(idx);
    const anchor = displayList.indexOf(selectionAnchor);
    if (end < 0) return;
    const start = anchor < 0 ? end : anchor;
    if (anchor < 0) selectionAnchor = idx;
    for (let pos = Math.min(start, end); pos <= Math.max(start, end); pos += 1) {
      selectedIdx.add(displayList[pos]);
    }
    el.results.querySelectorAll('.card').forEach((card) => {
      const checked = selectedIdx.has(Number(card.dataset.resultIndex));
      card.classList.toggle('selected', checked);
      card.querySelector('.pick').checked = checked;
    });
    notifySelection();
  }

  function buildCard(m, idx) {
    const item = Bridge.itemForPath(m.video_path);
    const card = document.createElement('div');
    cardMatches.set(card, m);
    const initiallySelected = selectedIdx.has(idx);
    card.className = 'card' + (item ? '' : ' missing') + (initiallySelected ? ' selected' : '');
    if (activeMatch === m) card.classList.add('preview-active');
    card.dataset.sceneKey = String(ArchiveStore.sceneKey(m));
    card.dataset.resultIndex = String(idx);
    card.title = '双击或 Enter 预览 · Ctrl/Shift 多选 · 右键整理';
    // 网格内只有一张卡片可 Tab 进入（roving tabindex），其余用方向键移动
    card.tabIndex = gridTabStop ? -1 : 0;
    gridTabStop = true;

    const thumbBox = document.createElement('div');
    thumbBox.className = 'thumb-box';
    const img = document.createElement('img');
    img.className = 'thumb';
    img.alt = m.video_name;
    img.draggable = false;
    matchThumbnails.set(m, img);
    thumbBox.appendChild(img);
    ThumbLoader.load(img, Api.previewUrl(m.video_path, thumbFrame(m)));
    bindHover(thumbBox, m);
    if (typeof MediaDrag !== 'undefined') {
      MediaDrag.bindOriginal(thumbBox, () => selectedIdx.has(idx) ? getSelectedMatches() : [m], stopHoverPreview);
    }

    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.className = 'pick';
    pick.title = '选中此片段';
    pick.checked = initiallySelected;
    pick.addEventListener('click', (e) => {
      e.stopPropagation();
      if (e.shiftKey) selectRange(idx);
    });
    pick.addEventListener('change', () => {
      // Shift 点击已在 click 中更新整段，避免 change 重置范围起点。
      if (pick.checked !== selectedIdx.has(idx)) setCardSelection(idx, pick.checked, card, pick);
    });

    const meta = document.createElement('div');
    meta.className = 'meta';
    const name = document.createElement('div');
    name.className = 'name';
    name.textContent = m.video_name;
    name.title = m.video_path;
    const sub = document.createElement('div');
    sub.className = 'sub';
    const badge = m.both_hit ? '<span class="badge-both" title="文本与视觉两路均命中">双</span>' : '';
    // AI 查询增强下被多条改写查询同时命中的场景更可信，展示 ×N 徽标
    const mq = Array.isArray(m.matched_queries) ? m.matched_queries : [];
    const multi = mq.length > 1
      ? `<span class="badge-multi" title="${esc(mq.map((q) => `${q.text}（${Number(q.similarity || 0).toFixed(1)}）`).join('\n'))}">×${mq.length}</span>`
      : '';
    const aesthetics = Number.isFinite(m.aesthetic_score)
      ? `<span class="badge-aesthetic" title="${esc(PreviewInspector.aestheticDetails(m))}">美学 ${m.aesthetic_score.toFixed(1)}</span>` : '';
    const manual = m.manualScore ? '<span class="badge-manual" title="人工分数，更新时保留">人工</span>' : '';
    const scoreText = !m.manualScore && Number.isFinite(m.palette_score)
      ? `近色 ${Math.round(100 * m.palette_score)}%` : Number(m.similarity).toFixed(1);
    const durSec = Number(m.duration_seconds);
    const durText = Number.isFinite(durSec) && durSec > 0 ? ` · ${durSec < 10 ? durSec.toFixed(1) : Math.round(durSec)}s` : '';
    sub.innerHTML = `<span>${esc(fmtTime(m.start))} – ${esc(fmtTime(m.end))}<span class="dur">${durText}</span></span>`
      + `<span>${multi}${badge}${manual}${aesthetics}<span class="sim">${scoreText}</span></span>`;
    meta.appendChild(name);
    meta.appendChild(sub);
    if (typeof ShotTools !== 'undefined') ShotTools.cacheThumbnail(img, m);
    if (newKeys.has(ArchiveStore.sceneKey(m))) {
      const badgeNew = document.createElement('span');
      badgeNew.className = 'badge-new';
      badgeNew.textContent = '本次新增';
      thumbBox.appendChild(badgeNew);
    }
    if (!item) {
      const tag = document.createElement('div');
      tag.className = 'missing-tag';
      tag.textContent = '素材已不在库中（可在设置中重建索引清理）';
      meta.appendChild(tag);
    }

    const similarBtn = document.createElement('button');
    similarBtn.className = 'similar-btn';
    similarBtn.textContent = '预览';
    similarBtn.title = '打开预览，选定画面后可找相似';
    similarBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openPreviewAt(displayList.indexOf(idx));
    });

    card.appendChild(thumbBox);
    card.appendChild(pick);
    card.appendChild(similarBtn);
    card.appendChild(meta);
    card.addEventListener('mousedown', (e) => {
      if (e.button === 0 && e.shiftKey) e.preventDefault();
    });
    card.addEventListener('click', (e) => {
      if (e.shiftKey) {
        e.preventDefault();
        selectRange(idx);
        return;
      }
      if (e.ctrlKey || e.metaKey) {
        setCardSelection(idx, !selectedIdx.has(idx), card, pick);
      } else {
        clearSelection();
        setCardSelection(idx, true, card, pick);
      }
    });
    card.addEventListener('dblclick', (e) => {
      if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.target.closest('button, input')) {
        openPreviewAt(displayList.indexOf(idx));
        card.focus({ preventScroll: true });
      }
    });
    card.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!selectedIdx.has(idx)) {
        clearSelection();
        setCardSelection(idx, true, card, pick);
      }
    });
    return card;
  }

  function buildGroup(g) {
    const details = document.createElement('details');
    details.className = 'vgroup';
    details.dataset.videoPath = Bridge.normalizePath(lastMatches[g.idxs[0]].video_path);
    details.open = true;
    const summary = document.createElement('summary');
    const scores = g.idxs.map((idx) => lastMatches[idx].similarity).filter(Number.isFinite);
    const best = scores.length ? scores.reduce((a, b) => Math.max(a, b), -Infinity).toFixed(1) : '—';
    summary.innerHTML = `<b>${esc(g.name)}</b><span class="vgroup-info">${g.idxs.length} 个场景 · 最高 ${best}</span>`;
    const body = document.createElement('div');
    body.className = 'vgroup-body';
    let shown = 0;
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'group-load-more';
    const appendBatch = () => {
      const end = Math.min(shown + CHUNK_SIZE, g.idxs.length);
      for (let i = shown; i < end; i += 1) {
        const idx = g.idxs[i];
        body.appendChild(buildCard(lastMatches[idx], idx));
      }
      shown = end;
      details.dataset.loaded = String(shown);
      more.textContent = `加载更多场景（${shown}/${g.idxs.length}）`;
      more.hidden = shown === g.idxs.length;
    };
    more.addEventListener('click', appendBatch);
    details.addEventListener('toggle', () => { if (details.open && shown === 0) appendBatch(); });
    appendBatch();
    details.appendChild(summary);
    details.appendChild(body);
    details.appendChild(more);
    return details;
  }

  function renderNextChunk() {
    const frag = document.createDocumentFragment();
    let added = 0;

    if (view.grouped) {
      while (groupPtr < groups.length && added < CHUNK_SIZE) {
        const g = groups[groupPtr];
        frag.appendChild(buildGroup(g));
        added += g.idxs.length;
        groupPtr += 1;
      }
    } else {
      const end = Math.min(flatPtr + CHUNK_SIZE, displayList.length);
      for (let p = flatPtr; p < end; p += 1) {
        frag.appendChild(buildCard(lastMatches[displayList[p]], displayList[p]));
      }
      added = end - flatPtr;
      flatPtr = end;
    }

    el.results.appendChild(frag);
    updateSentinel();
  }

  function updateSentinel() {
    const oldSentinel = el.results.querySelector('.sentinel');
    if (oldSentinel) { sentinelObserver.unobserve(oldSentinel); oldSentinel.remove(); }

    const remaining = view.grouped ? groupPtr < groups.length : flatPtr < displayList.length;
    if (remaining) {
      const shown = view.grouped
        ? groups.slice(0, groupPtr).reduce((s, g) => s + g.idxs.length, 0)
        : flatPtr;
      const sentinel = document.createElement('div');
      sentinel.className = 'sentinel';
      sentinel.textContent = `已显示 ${shown}/${displayList.length}，下滑加载更多…`;
      el.results.appendChild(sentinel);
      sentinelObserver.observe(sentinel);
    }
  }

  function countWithoutProjectRestrictions(currentProject) {
    if (!currentProject || !lastMatches.length) return 0;
    const scopeRestricted = resultScopePaths() != null;
    const defaults = currentProject.defaults || {};
    const minDurRestricted = Number.isFinite(defaults.minDur) && defaults.minDur > 0 && view.minDur === defaults.minDur;
    const minAestheticRestricted = Number.isFinite(defaults.minAesthetic) && defaults.minAesthetic > 0
      && archiveFilter.minAesthetic === defaults.minAesthetic;
    if (!scopeRestricted && !minDurRestricted && !minAestheticRestricted) return 0;
    return computeDisplayList({
      ignoreScope: scopeRestricted,
      ignoreMinDur: minDurRestricted,
      ignoreMinAesthetic: minAestheticRestricted,
    }).length;
  }

  function renderProjectBlockedEmptyState(currentProject, availableCount) {
    const cfg = typeof Config !== 'undefined' ? Config.get() : null;
    let scopeLabel = '整个库';
    if (cfg?.scopeMode === 'custom') scopeLabel = `指定 ${cfg.scopeFolderIds.length} 个文件夹`;
    else if (cfg?.scopeMode === 'exclude') scopeLabel = `排除 ${cfg.scopeFolderIds.length} 个文件夹`;
    if (cfg?.scopeExcludeFolderIds?.length) scopeLabel += `，另排除 ${cfg.scopeExcludeFolderIds.length} 个`;
    const followStatus = cfg?.scopeFollow ? document.getElementById('scope-follow-status')?.textContent?.trim() : '';
    const reason = resultScopePaths() != null
      ? (cfg?.scopeFollow && followStatus && !followStatus.includes('未选中') && !followStatus.includes('读取中')
        ? `跟随范围（${followStatus}）`
        : scopeLabel !== '整个库' ? `范围（${scopeLabel}）` : '范围')
      : '默认筛选条件';
    const message = Dom.h('p', {
      text: `当前组合筛选下没有片段，项目「${currentProject.name}」的${reason}限制了结果（切换至全部可查看 ${availableCount} 个片段）。`,
    });
    const switchBtn = Dom.h('button', {
      id: 'empty-switch-all',
      type: 'button',
      className: 'primary',
      text: '切换至全部',
      onclick: () => {
        Promise.resolve(EditProjects.switchToAll()).catch((error) => Dom.toast(error.message, true));
      },
    });
    const scopeBtn = Dom.h('button', {
      id: 'empty-adjust-scope',
      type: 'button',
      text: '调整项目范围',
      onclick: () => {
        Promise.resolve(EditProjects.openScopeDialog()).catch((error) => Dom.toast(error.message, true));
      },
    });
    el.emptyState.replaceChildren(
      message,
      Dom.h('div', { className: 'empty-state-actions' }, switchBtn, scopeBtn)
    );
  }

  /* ---------- 视图栏：检索来源、活跃筛选胶囊、阈值与排序镜像 ---------- */
  function resultSourceLabel() {
    if (document.body?.dataset?.topic === 'true' || !lastRecipe) return '';
    const r = lastRecipe;
    const q = lastQuery || r.query || '';
    if (r.refinement) return `结果内再搜「${q}」`;
    if (r.kind === 'text') return r.payload?.aiPlan ? `文本 · AI 改写「${q}」` : `文本「${q}」`;
    if (r.kind === 'visual') return r.payload?.continuation ? '接续画面' : '以图搜';
    if (r.kind === 'hybrid') return `文本 × 画面「${q}」`;
    if (r.kind === 'feedback') return '正负样例检索';
    if (r.kind === 'sequence') return `时序「${q}」`;
    return q;
  }

  function renderResultSource() {
    const node = document.getElementById('result-source');
    if (!node) return;
    const label = resultSourceLabel();
    node.textContent = label;
    const detail = lastRecipe?.kind === 'visual' && !lastRecipe?.payload?.continuation && (lastQuery || lastRecipe?.query)
      ? `${label}：${lastQuery || lastRecipe.query}` : label;
    node.title = label ? `当前结果来源：${detail}` : '';
    node.classList.toggle('hidden', !label);
    if (node.dataset) node.dataset.kind = lastRecipe?.refinement ? 'refine' : (lastRecipe?.kind || '');
    // 视图栏阈值镜像只对文本分数（含结果内再搜）有意义，视觉/时序等分数尺度不同
    if (el.viewBar?.dataset) el.viewBar.dataset.resultKind = lastRecipe?.kind || '';
  }

  // 修改原控件并派发其原有事件，筛选逻辑仍由原监听统一处理。
  function setFilterControl(id, value, eventName = 'change') {
    const input = document.getElementById(id);
    if (!input) return;
    if (input.type === 'checkbox') input.checked = !!value;
    else input.value = value;
    input.dispatchEvent(new Event(eventName, { bubbles: true }));
  }

  function activeFilterChips() {
    const chips = [];
    const add = (text, remove) => chips.push({ text, remove });
    const topic = document.body?.dataset?.topic === 'true';
    const f = archiveFilter || {};
    if (resultScopePaths() != null) {
      const label = document.getElementById(topic ? 'topic-filter-scope' : 'btn-scope')?.textContent?.trim() || '指定文件夹';
      add(`范围：${label}`, () => document.dispatchEvent(new CustomEvent('search-scope-clear')));
    }
    if (archiveTime?.mode && archiveTime.mode !== 'all') {
      add(`加入时间：${SearchRecipe.timeLabel ? SearchRecipe.timeLabel(archiveTime) : '已限定'}`, () => {
        const select = topic ? document.querySelector('#topic-time-filter select') : document.getElementById('search-time');
        if (!select) return;
        select.value = 'all';
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    if (topic && f.minScore != null) add(`最低分 ≥ ${f.minScore}`, () => setFilterControl('topic-filter-threshold', ''));
    if (view.minDur > 0) add(`时长 ≥ ${view.minDur}s`, () => setFilterControl('view-min-dur', 0));
    if (f.maxDur != null) add(`时长 ≤ ${f.maxDur}s`, () => setFilterControl('result-max-dur', ''));
    if (f.query?.trim()) add(`视频名：${f.query.trim()}`, () => setFilterControl('topic-scene-query', '', 'input'));
    if (f.tags?.trim()) add(`标签：${f.tags.trim()}`, () => setFilterControl('result-tags', '', 'input'));
    if (f.minAesthetic != null) add(`美学 ≥ ${f.minAesthetic}`, () => setFilterControl('result-aesthetic-min', ''));
    if (f.source && f.source !== 'all') add(f.source === 'manual' ? '仅人工评分' : '未人工评分', () => setFilterControl('topic-scene-source', 'all'));
    if (f.membership && f.membership !== 'all') add(f.membership === 'collected' ? '已收录' : '尚未收录', () => setFilterControl('result-membership', 'all'));
    if (f.videoLimit > 0) add(`每素材前 ${f.videoLimit} 个`, () => setFilterControl('result-video-limit', '0'));
    if (f.queryHits > 0) add(`命中 ≥ ${f.queryHits} 条改写`, () => setFilterControl('result-query-hits', '0'));
    if (f.dedupFiles === false) add('显示相同文件', () => setFilterControl('result-dedup-files', true));
    const kind = document.getElementById('motion-kind')?.value || '';
    const power = document.getElementById('motion-power')?.value || '';
    if (kind || power) {
      add(`片头运镜：${[kind, power].filter(Boolean).join(' · ')}`, () => {
        const powerInput = document.getElementById('motion-power');
        if (powerInput) powerInput.value = '';
        setFilterControl('motion-kind', '');
      });
    }
    if (document.getElementById('color-menu')?.classList?.contains('has-color')) {
      add('按颜色', () => document.getElementById('color-clear')?.click());
    }
    return chips;
  }

  function renderActiveFilters() {
    const box = document.getElementById('active-filters');
    if (!box || typeof Dom === 'undefined' || typeof box.replaceChildren !== 'function') return;
    const chips = lastMatches.length ? activeFilterChips() : [];
    box.classList.toggle('hidden', chips.length === 0);
    if (!chips.length) { box.replaceChildren(); return; }
    box.replaceChildren(
      Dom.h('span', { className: 'active-filters-label', text: '筛选中' }),
      chips.map(({ text, remove }) => Dom.h('button', { type: 'button', className: 'filter-chip', title: `移除「${text}」`,
        onclick: () => { try { remove(); } catch (error) { Dom.toast(error.message, true); } } },
      Dom.h('span', { className: 'filter-chip-text', text }),
      Dom.h('span', { className: 'filter-chip-x', text: '×', attrs: { 'aria-hidden': 'true' } }))),
      chips.length > 1 ? Dom.h('button', { type: 'button', className: 'filter-chip-clear', text: '清除全部',
        onclick: () => document.getElementById('result-filter-clear')?.click() }) : null);
  }

  /* ---------- 结果网格键盘导航 ---------- */
  let gridTabStop = false;

  // 向下/向右到已渲染末尾时先加载下一批，再找相邻卡片
  function neighborCardLoading(card, key) {
    let next = neighborCard(card, key);
    const remaining = view.grouped ? groupPtr < groups.length : flatPtr < displayList.length;
    if (!next && remaining && (key === 'ArrowDown' || key === 'ArrowRight')) {
      renderNextChunk();
      next = neighborCard(card, key);
    }
    return next;
  }

  function neighborCard(card, key) {
    const cards = [...el.results.querySelectorAll('.card')];
    const i = cards.indexOf(card);
    if (i < 0) return null;
    if (key === 'ArrowLeft') return cards[i - 1] || null;
    if (key === 'ArrowRight') return cards[i + 1] || null;
    const down = key === 'ArrowDown';
    const base = card.getBoundingClientRect();
    let best = null;
    let rowTop = null;
    let bestDist = Infinity;
    for (let j = i + (down ? 1 : -1), n = 0; j >= 0 && j < cards.length && n < 600; j += down ? 1 : -1, n += 1) {
      const r = cards[j].getBoundingClientRect();
      if (!r.height) continue;
      if (down ? r.top <= base.top + 4 : r.top >= base.top - 4) continue;
      if (rowTop == null) rowTop = r.top;
      else if (Math.abs(r.top - rowTop) > 4) break;
      const dist = Math.abs(r.left - base.left);
      if (dist < bestDist) { best = cards[j]; bestDist = dist; }
    }
    return best;
  }

  // 未打开预览：方向键移动并单选，Shift+方向键扩选，Enter 预览，空格勾选，Esc 清空选择。
  // 已打开预览：←/→ 仍由全局切换预览（焦点跟随），↑/↓ 按列切换预览。
  function bindGridKeyboard() {
    el.results.addEventListener('focusin', (e) => {
      const card = e.target?.closest?.('.card');
      if (!card || card.tabIndex === 0) return;
      el.results.querySelectorAll('.card[tabindex="0"]').forEach((other) => { other.tabIndex = -1; });
      card.tabIndex = 0;
    });
  }

  function handleResultKeys(e) {
    if (document.querySelector('dialog[open]') || e.defaultPrevented || e.isComposing) return;
    const tag = (e.target && e.target.tagName) || '';
    const inField = e.target?.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA'].includes(tag);
    const menuOpen = !!document.querySelector('details.compact-menu[open]');
    const card = e.target?.classList?.contains('card') && el.results?.contains(e.target) ? e.target : null;
    const onWarehouse = document.body.dataset.page === 'warehouse';
    // 1. Esc：菜单（由菜单自身关闭）> 预览 > 清空选择
    if (e.key === 'Escape') {
      if (menuOpen) return;
      if (activeMatch) {
        const back = el.results?.querySelector?.('.card.preview-active');
        const focusInside = back && (el.results.contains(document.activeElement)
          || document.getElementById('inspector')?.contains(document.activeElement) || document.activeElement === document.body);
        closePreview();
        if (focusInside && back.isConnected) back.focus({ preventScroll: true });
      } else if (card && selectedIdx.size) {
        e.preventDefault();
        clearSelection();
      }
      return;
    }
    if (inField || e.altKey || e.metaKey) return;
    // 2. 预览中：播放、逐帧、收录、切换
    if (activeMatch) {
      if (e.ctrlKey || e.shiftKey) return;
      if (!onWarehouse && !menuOpen) {
        if (e.key === ' ' && !['BUTTON', 'SUMMARY', 'A', 'VIDEO'].includes(tag)) {
          e.preventDefault();
          if (e.repeat) return;
          const video = el.previewVideo;
          if (video.paused) {
            if (video.currentTime >= activeMatch.end_frame / (activeMatch.fps || 25)) {
              video.currentTime = previewStartFrame(activeMatch) / (activeMatch.fps || 25);
            }
            video.play().catch((error) => Dom.toast(error.message, true));
          } else video.pause();
          return;
        }
        if (e.key === ',' || e.key === '.') {
          e.preventDefault();
          try { stepPreviewFrame(e.key === ',' ? -1 : 1); } catch (error) { Dom.toast(error.message, true); }
          return;
        }
        const id = { s: 'btn-preview-topic-add', x: 'btn-preview-less' }[e.key.toLowerCase()];
        const button = id && document.getElementById(id);
        if (button && !button.disabled && !button.classList.contains('hidden') && !e.repeat) {
          e.preventDefault(); button.click(); return;
        }
      }
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        openPreviewAt(activePos + (e.key === 'ArrowRight' ? 1 : -1));
        if (card) setTimeout(() => el.results.querySelector('.card.preview-active')?.focus(), 0);
        return;
      }
      // 焦点不在卡片上（如点过预览区按钮）时也按列切换；视频控件上保留原生音量键
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && tag !== 'VIDEO' && !onWarehouse) {
        const current = card || el.results?.querySelector?.('.card.preview-active');
        const next = current && neighborCardLoading(current, e.key);
        e.preventDefault();
        if (!next) return;
        openPreviewAt(displayList.indexOf(Number(next.dataset.resultIndex)));
        next.focus();
      }
      return;
    }
    // 3. 结果网格（焦点在卡片上，未打开预览）
    if (!card || e.ctrlKey) return;
    const idx = Number(card.dataset.resultIndex);
    if (['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      e.preventDefault();
      const next = neighborCardLoading(card, e.key);
      if (!next) return;
      const nextIdx = Number(next.dataset.resultIndex);
      if (e.shiftKey) {
        const anchor = selectionAnchor ?? idx;
        clearSelection();
        selectionAnchor = anchor;
        selectRange(nextIdx);
      } else {
        clearSelection();
        setCardSelection(nextIdx, true, next, next.querySelector('.pick'));
      }
      next.focus();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      openPreviewAt(displayList.indexOf(idx));
    } else if (e.key === ' ') {
      e.preventDefault();
      if (!e.repeat) setCardSelection(idx, !selectedIdx.has(idx), card, card.querySelector('.pick'));
    }
  }

  /* ---------- 空白区状态：未搜索时按服务/索引状态给出引导，无结果时给出原因与操作 ---------- */
  let serviceInfo = { state: 'starting', message: '', summary: null };

  function isWelcomeState() {
    return !lastRecipe && !lastQuery && lastMatches.length === 0 && document.body?.dataset?.topic !== 'true';
  }

  function welcomeModel() {
    const s = serviceInfo;
    const indexing = typeof Indexer !== 'undefined' && Indexer.isRunning?.();
    if (s.state === 'starting') {
      return { key: 'starting', loading: true, title: '正在启动搜索服务…', hints: ['首次启动需要加载模型，请稍候。'] };
    }
    if (s.state === 'offline') {
      return { key: `offline:${s.message}`, title: '搜索服务未连接',
        hints: [s.message || '可在设置中检查项目路径，或重启搜索服务。'], actions: [{ id: 'btn-settings', text: '打开设置', primary: true }] };
    }
    if (indexing) {
      return { key: 'indexing', loading: true, title: '正在建立索引',
        hints: ['索引期间暂不能搜索，进度见左下角，可随时停止。'] };
    }
    const sum = s.summary;
    if (sum && sum.indexed === 0 && sum.missing > 0) {
      return { key: `noindex:${sum.missing}`, title: '素材库还没有索引',
        hints: [`共 ${sum.missing} 个视频待索引。首次需要加载模型并逐个视频抽帧，耗时与视频数量成正比；之后为增量更新。`],
        actions: [{ id: 'btn-index-primary', primary: true }] };
    }
    const hints = ['用自然语言描述画面，也可以直接 Ctrl+V 粘贴一张图片以图搜视频。',
      '用「-词」排除不想要的画面；用「开门 → 进屋」搜同一视频中先后出现的两个画面。'];
    if (sum && sum.missing > 0) hints.push(`另有 ${sum.missing} 个新视频尚未索引，暂不会出现在结果中。`);
    return { key: `ready:${sum?.missing || 0}`, title: '输入描述开始搜索', hints,
      examples: ['夜晚的城市街道', '人物特写', '海边日落', '开门 → 进屋'] };
  }

  // 统一的空白区内容：标题 + 说明 + 可点击操作；测试桩缺少 DOM 能力时退回纯文本。
  function renderEmptyBlock({ title, hints = [], actions = [], examples = [], loading = false, key = '' }) {
    const box = el.emptyState;
    if (!box) return;
    if (box.dataset) box.dataset.welcome = key;
    if (typeof Dom === 'undefined' || typeof box.replaceChildren !== 'function') {
      box.innerHTML = `<p>${esc([title, ...hints].join('，'))}</p>`;
      return;
    }
    const nodes = [];
    if (loading) nodes.push(Dom.h('span', { className: 'empty-spinner', attrs: { 'aria-hidden': 'true' } }));
    nodes.push(Dom.h('p', { className: 'empty-title', text: title }));
    hints.filter(Boolean).forEach((hint) => nodes.push(Dom.h('p', { className: 'hint', text: hint })));
    const buttons = actions.map(({ id, text, primary, onclick }) => {
      const target = id ? document.getElementById(id) : null;
      return Dom.h('button', { type: 'button', className: primary ? 'primary' : '',
        text: text || target?.textContent?.trim() || '开始',
        disabled: !!target?.disabled,
        onclick: onclick || (() => { const node = document.getElementById(id); if (node && !node.disabled) node.click(); }) });
    });
    if (buttons.length) nodes.push(Dom.h('div', { className: 'empty-state-actions' }, buttons));
    if (examples.length) {
      nodes.push(Dom.h('div', { className: 'empty-state-actions empty-examples' },
        Dom.h('span', { className: 'hint', text: '试试：' }),
        examples.map((query) => Dom.h('button', { type: 'button', className: 'tag-chip', text: query, onclick: () => {
          const input = document.getElementById('query');
          if (!input) return;
          input.value = query;
          input.focus();
          const searchButton = document.getElementById('btn-search');
          if (searchButton && !searchButton.disabled) searchButton.click();
        } }))));
    }
    box.replaceChildren(Dom.h('div', { className: key ? 'empty-welcome' : 'empty-message' }, nodes));
  }

  function refreshWelcome(force = false) {
    if (!el.emptyState || busy || !isWelcomeState()) return;
    const model = welcomeModel();
    if (!force && el.emptyState.dataset?.welcome === model.key && el.emptyState.querySelector?.('.empty-welcome')) {
      // 状态未变时只同步按钮可用性，不重建节点（避免抢焦点和闪烁）
      el.emptyState.querySelectorAll?.('.empty-state-actions button:not(.tag-chip)').forEach((button, i) => {
        const id = model.actions?.[i]?.id;
        if (id) button.disabled = !!document.getElementById(id)?.disabled;
      });
      return;
    }
    renderEmptyBlock(model);
  }

  function setServiceState(state, message = '') {
    serviceInfo = { ...serviceInfo, state, message };
    refreshWelcome();
  }

  function setIndexSummary(summary) {
    serviceInfo = { ...serviceInfo, summary: summary || null };
    refreshWelcome();
  }

  function render(preservePreview = false) {
    const preIdxs = filterPreDedupIndices();
    scheduleFileHashes(preIdxs);
    const reuseCards = preservePreview && !view.grouped;
    if (!preservePreview) selectionAnchor = null;
    renderGeneration += 1;
    if (!preservePreview) {
      document.dispatchEvent(new CustomEvent('search-context'));
      closePreview();
    }
    stopHoverPreview();
    if (!reuseCards) ThumbLoader.clear();
    if (sentinelObserver) sentinelObserver.disconnect();
    sentinelObserver = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) renderNextChunk();
    }, { root: el.results, rootMargin: '400px' });

    // 剔除已被过滤掉的勾选项，避免批量操作命中看不见的结果
    displayList = computeDisplayList({ preIdxs });
    const visible = new Set(displayList);
    [...selectedIdx].forEach((i) => { if (!visible.has(i)) selectedIdx.delete(i); });

    groups = view.grouped ? computeGroups() : [];
    // 分组会重排视觉顺序：把 displayList 拍平成与渲染一致的顺序，
    // openPreviewAt/时间轴/←→导航都以 displayList 位置为准，两者必须同构
    if (view.grouped) displayList = groups.flatMap((g) => g.idxs);
    if (preservePreview && activeMatch) {
      activePos = displayList.indexOf(lastMatches.indexOf(activeMatch));
      if (activePos < 0) closePreview();
      else renderTimeline(activeMatch, activePos);
    }
    if (reuseCards) {
      flatPtr = 0;
      for (const card of el.results.querySelectorAll('.card')) {
        if (Number(card.dataset.resultIndex) === displayList[flatPtr]) flatPtr++;
        else { ThumbLoader.discard(card.querySelector('.thumb')); card.remove(); }
      }
    } else {
      el.results.innerHTML = '';
      el.results.scrollTop = 0;
      gridTabStop = false;
      flatPtr = 0;
    }
    if (reuseCards) gridTabStop = !!el.results.querySelector('.card[tabindex="0"]');
    el.results.classList.toggle('grouped', view.grouped);
    groupPtr = 0;
    notifySelection();

    const has = displayList.length > 0;
    el.emptyState.classList.toggle('hidden', has);
    el.viewBar.classList.toggle('hidden', lastMatches.length === 0 && !lastRecipe?.refinement);
    const refinement = lastRecipe?.refinement;
    document.getElementById('result-refine-controls').classList.toggle('hidden', !refinement);
    if (refinement) {
      const chain = document.getElementById('result-search-chain');
      chain.textContent = `${refinement.label} → ${lastQuery}`;
      chain.title = chain.textContent;
      document.getElementById('result-refine-weight').value = refinement.weight;
      document.getElementById('result-refine-old').textContent = 10 - refinement.weight;
      document.getElementById('result-refine-new').textContent = refinement.weight;
    }
    if (el.localFilters) {
      el.localFilters.classList.remove('hidden');
      const values = { 'topic-scene-query': archiveFilter.query, 'topic-scene-source': archiveFilter.source,
        'result-tags': archiveFilter.tags || '', 'result-membership': archiveFilter.membership || 'all',
        'result-video-limit': archiveFilter.videoLimit || 0, 'result-query-hits': archiveFilter.queryHits || 0,
        'result-aesthetic-min': archiveFilter.minAesthetic ?? '', 'result-max-dur': archiveFilter.maxDur ?? '', 'topic-filter-threshold': archiveFilter.minScore ?? '' };
      Object.entries(values).forEach(([id, value]) => {
        const input = document.getElementById(id);
        if (input) input.value = value;
      });
      const dedupInput = document.getElementById('result-dedup-files');
      if (dedupInput) dedupInput.checked = !!archiveFilter.dedupFiles;
      document.getElementById('result-filter-error').textContent = '';
      renderShotTagChips();
      const membershipStatus = document.getElementById('result-membership-status');
      if (membershipStatus) {
        membershipStatus.replaceChildren();
        if (archiveFilter.membership && archiveFilter.membership !== 'all' && !topicMembership) {
          membershipStatus.append(Dom.h('button', { type: 'button', text: `${topicMembershipStatus} · 重试`,
            onclick: () => TopicRelations.ensure().catch((error) => Dom.toast(error.message, true)) }));
        }
      }
    }
    const hasLocalFilter = archiveFilter.query.trim() || archiveFilter.source !== 'all'
      || archiveFilter.tags?.trim() || (archiveFilter.orientation || 'all') !== 'all' || archiveFilter.maxDur != null
      || archiveFilter.minAesthetic != null || archiveFilter.minScore != null || (archiveFilter.membership && archiveFilter.membership !== 'all')
      || archiveFilter.videoLimit > 0 || archiveFilter.queryHits > 0
      || resultScopePaths() != null;
    document.getElementById('filter-active-indicator')?.classList.toggle('hidden', !hasLocalFilter && view.minDur <= 0 && archiveTime.mode === 'all');
    el.resultCount.textContent = view.minDur > 0 || archiveTime.mode !== 'all' || hasLocalFilter || displayList.length !== lastMatches.length
      ? `${displayList.length}/${lastMatches.length} 条`
      : `${lastMatches.length} 条`;
    renderResultSource();
    renderActiveFilters();
    if (!has) {
      const currentProject = typeof EditProjects !== 'undefined' ? EditProjects.current() : null;
      const projectBlockedCount = currentProject && lastMatches.length > 0
        ? countWithoutProjectRestrictions(currentProject)
        : 0;
      if (archiveFilter.membership && archiveFilter.membership !== 'all' && !topicMembership) {
        el.emptyState.innerHTML = `<p>${esc(topicMembershipStatus)}，请在筛选菜单中重试。</p>`;
      } else if (projectBlockedCount > 0) {
        renderProjectBlockedEmptyState(currentProject, projectBlockedCount);
      } else if (lastMatches.length > 0 && hasLocalFilter) {
        const clear = document.getElementById('result-filter-clear');
        renderEmptyBlock({ title: '当前组合筛选下没有片段',
          hints: [`共 ${lastMatches.length} 个片段被筛掉，可清除筛选或调整时间与片段时长。标签使用 Eagle 素材信息。`],
          actions: clear ? [{ id: 'result-filter-clear', text: '清除筛选' }] : [] });
      } else if (lastMatches.length > 0 && archiveTime.mode !== 'all') {
        renderEmptyBlock({ title: '当前时间筛选下没有结果',
          hints: ['可切回「不限时间」或调整时长。缺少加入 Eagle 时间的素材不参与时间筛选。'] });
      } else if (lastMatches.length > 0) {
        renderEmptyBlock({ title: '当前时长过滤下没有结果', hints: ['调低「≥秒」试试。'] });
      } else if (isWelcomeState()) {
        refreshWelcome(true);
      } else {
        renderEmptyBlock({ title: '没有匹配结果', hints: ['可尝试降低阈值，或换个更具体的画面描述。'] });
      }
      return;
    }
    if (reuseCards && flatPtr >= CHUNK_SIZE) updateSentinel();
    else renderNextChunk();
  }

  /* ---------- 预览面板：同视频命中时间轴 ---------- */
  function renderTimeline(match, pos) {
    const tl = el.timeline;
    tl.innerHTML = '';
    const key = Bridge.normalizePath(match.video_path);
    const sameVideo = []; // [{pos, m}]
    displayList.forEach((idx, p) => {
      if (Bridge.normalizePath(lastMatches[idx].video_path) === key) {
        sameVideo.push({ pos: p, m: lastMatches[idx] });
      }
    });
    if (sameVideo.length < 2) {
      tl.classList.add('hidden');
      return;
    }
    tl.classList.remove('hidden');
    const fps = match.fps || 25;
    // 时间轴总长：优先 Eagle 素材的时长，否则用命中场景的最大结束帧估算
    const item = Bridge.itemForPath(match.video_path);
    const maxEnd = Math.max(...sameVideo.map((s) => s.m.end_frame)) / fps;
    const total = Math.max(item && item.duration ? item.duration : 0, maxEnd) || maxEnd;
    sameVideo.forEach((s) => {
      const seg = document.createElement('div');
      seg.className = 'tl-seg' + (s.pos === pos ? ' active' : '');
      const left = (s.m.start_frame / fps / total) * 100;
      const width = Math.max(((s.m.end_frame - s.m.start_frame) / fps / total) * 100, 0.8);
      seg.style.left = `${Math.min(left, 99)}%`;
      seg.style.width = `${Math.min(width, 100 - left)}%`;
      seg.title = `${fmtTime(s.m.start)} – ${fmtTime(s.m.end)}  相似度 ${Number(s.m.similarity).toFixed(1)}`;
      seg.addEventListener('click', (e) => {
        e.stopPropagation();
        openPreviewAt(s.pos);
      });
      tl.appendChild(seg);
    });
  }

  /* ---------- 点击预览（支持 ←/→ 键盘切换）---------- */

  function openPreviewAt(pos, userInitiated = true) {
    if (pos < 0 || pos >= displayList.length) return;
    activePos = pos;
    const match = lastMatches[displayList[pos]];
    if (userInitiated && typeof EditProjects !== 'undefined') {
      try { EditProjects.signal(match, 'preview'); }
      catch (error) { Dom.toast('项目预览记录未保存：'+error.message,true); }
    }
    openPreview(match);
    renderTimeline(match, pos);
    PreviewInspector.renderPreviewTags(match, el.previewTags);
    renderPreviewFolders(match);
  }

  function openPreviewByKey(key) {
    const pos = displayList.findIndex((index) => ArchiveStore.sceneKey(lastMatches[index]) === key);
    if (pos < 0) return false;
    openPreviewAt(pos, false);
    return true;
  }

  function openPreview(match) {
    const item = Bridge.itemForPath(match.video_path);
    const fps = match.fps || 25;
    const startSec = previewStartFrame(match) / fps;
    const endSec = match.end_frame / fps;
    // 取消上一轮加载并接管同源悬停播放器（含在途加载）。
    player.prepare(item);
    const changed = activeMatch !== match;
    activeMatch = match;
    document.dispatchEvent(new CustomEvent('preview-change'));
    // 封面复用已加载的卡片缩略图，否则用 Eagle 缩略图；已解码同源播放器由 PreviewPlayer 移除封面。
    const thumbnail = matchThumbnails.get(match);
    const poster = thumbnail?.complete && thumbnail.naturalWidth > 0 ? thumbnail.currentSrc || thumbnail.src : item?.thumbnailURL;
    player.start({ item, startSec, endSec, poster });

    const hybridInfo = match.both_hit
      ? '<br><span class="badge-both">双</span> 文本与视觉两路均命中'
      : '';
    const mqList = Array.isArray(match.matched_queries) && match.matched_queries.length > 1
      ? '<br>命中查询：' + match.matched_queries
        .map((q) => `${esc(q.text)}（${Number(q.similarity || 0).toFixed(1)}）`).join('、')
      : '';
    el.previewInfo.innerHTML =
      `<b>${esc(match.video_name)}</b><br>`
      + `片段：${esc(fmtTime(match.start))} – ${esc(fmtTime(match.end))}${hybridInfo}${mqList}`
      + (item ? '' : '<br><span style="color:var(--danger-text)">素材已不在 Eagle 库中</span>');
    if (Number.isFinite(match.continuation_similarity)) {
      el.previewInfo.append(Dom.h('p', { text: `开头复核 ${match.continuation_similarity.toFixed(1)} · 原检索 ${Number(match.similarity || 0).toFixed(1)}` }));
    } else if (match.continuation_error) {
      el.previewInfo.append(Dom.h('p', { className: 'form-error', text: `开头复核失败：${match.continuation_error}` }));
    }
    const sequence = document.getElementById('preview-sequence');
    if (sequence) {
      const steps = Array.isArray(match.sequence) ? match.sequence : [];
      sequence.classList.toggle('hidden', !steps.length);
      sequence.replaceChildren(...steps.map((step, index) => Dom.h('button', {
        type: 'button', className: 'sequence-step',
        text: `${index + 1}. ${step.query} · ${(step.original_start_frame / fps).toFixed(1)}–${((step.original_end_frame + 1) / fps).toFixed(1)} 秒 · ${Number(step.similarity || 0).toFixed(1)}`,
        onclick: () => {
          if (activeMatch !== match || !item) return;
          player.prepare(item);
          player.start({ item, startSec: step.original_start_frame / fps, endSec: (step.original_end_frame + 1) / fps, poster });
        },
      })));
    }
    if (el.btnRevealAll) el.btnRevealAll.disabled = !item;
    PreviewInspector.renderInspectorInfo(match, item);
    PreviewInspector.renderInspectorMembership(activeMatch, topicMembership, topicMembershipStatus);
    document.getElementById('inspector-empty')?.classList.add('hidden');
    el.results?.querySelectorAll('.card').forEach((card) => card.classList.toggle('preview-active', cardMatches.get(card) === match));
    el.previewPanel.classList.remove('hidden');
    if (changed && el.previewPanel.parentElement) el.previewPanel.parentElement.scrollTop = 0;
  }

  function closePreview() {
    player.close();
    folderRenderGeneration += 1;
    el.previewFolders?.replaceChildren();
    activeMatch = null;
    activePos = -1;
    document.getElementById('inspector-empty')?.classList.remove('hidden');
    el.results?.querySelectorAll('.preview-active').forEach((card) => card.classList.remove('preview-active'));
    player.teardown();
    document.dispatchEvent(new CustomEvent('preview-change'));
  }

  function captureFrame() { return player.captureFrame(activeMatch); }

  function captureCover() { return captureFrame(); }

  function stepPreviewFrame(direction) { player.stepFrame(activeMatch, direction); }

  function getPreviewSourceFrame() { return player.sourceFrameAt(activeMatch); }

  /* ---------- 结果存档载入 ---------- */
  function captureBrowsePosition() {
    if (!el.results?.getBoundingClientRect) return null;
    const rect = el.results.getBoundingClientRect();
    const cards = [...el.results.querySelectorAll('.card')];
    const anchor = cards.find((card) => {
      const bounds = card.getBoundingClientRect();
      return bounds.height > 0 && bounds.bottom > rect.top && bounds.top < rect.bottom;
    });
    return {
      scrollTop: el.results.scrollTop, rendered: flatPtr, groupCount: groupPtr,
      anchorKey: anchor?.dataset.sceneKey || null,
      anchorOffset: anchor ? anchor.getBoundingClientRect().top - rect.top : 0,
      groups: [...el.results.querySelectorAll('.vgroup')].map((group) => ({
        path: group.dataset.videoPath, loaded: Number(group.dataset.loaded), open: group.open,
      })),
    };
  }

  async function restoreBrowsePosition(position, { scroll = true } = {}) {
    if (!position || !el.results?.getBoundingClientRect) return false;
    const library = eagle.library.path;
    const generation = renderGeneration;
    const isCurrent = () => generation === renderGeneration && library === eagle.library.path
      && document.body.dataset.page !== 'warehouse';
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    if (!scroll) el.results.scrollTop = 0;
    // Show the initial batch before rebuilding a potentially deep browse history.
    await nextFrame();
    if (!isCurrent()) return false;
    if (view.grouped) {
      while (groupPtr < Math.min(position.groupCount || 0, groups.length)) {
        renderNextChunk();
        await nextFrame();
        if (!isCurrent()) return false;
      }
      const savedGroups = new Map((position.groups || []).map((group) => [group.path, group]));
      for (const group of el.results.querySelectorAll('.vgroup')) {
        const saved = savedGroups.get(group.dataset.videoPath);
        if (!saved) continue;
        group.open = saved.open;
        const more = group.querySelector('.group-load-more');
        while (!more.hidden && Number(group.dataset.loaded) < saved.loaded) {
          more.click();
          await nextFrame();
          if (!isCurrent()) return false;
        }
      }
    } else {
      while (flatPtr < Math.min(position.rendered || 0, displayList.length)) {
        renderNextChunk();
        await nextFrame();
        if (!isCurrent()) return false;
      }
    }
    if (!scroll) return false;
    const anchor = [...el.results.querySelectorAll('.card')].find((card) => card.dataset.sceneKey === position.anchorKey);
    const anchorRect = anchor?.getBoundingClientRect();
    const desired = anchorRect?.height > 0
      ? el.results.scrollTop + anchorRect.top - el.results.getBoundingClientRect().top - position.anchorOffset
      : position.scrollTop;
    el.results.scrollTop = Math.max(0, Number(desired) || 0);
    return el.results.scrollTop > 0;
  }

  function captureState() {
    return {
      library: SearchRecipe.normalize(lastRecipe?.library || eagle.library.path),
      matches: lastMatches.slice(), query: lastQuery,
      inspirationScope,
      fixedResultScope,
      resultSession,
      recipe: lastRecipe && SearchRecipe.clone(lastRecipe), view: { ...view },
      addedKeys: [...newKeys], time: SearchRecipe.clone(archiveTime),
      threshold: document.getElementById('threshold').value,
      selected: [...selectedIdx],
      filter: { ...archiveFilter }, position: captureBrowsePosition(),
    };
  }

  function refreshTopicMembership(find, status = '主题归属…') {
    const changed = topicMembership !== find || topicMembershipStatus !== status;
    topicMembership = find;
    topicMembershipStatus = status;
    PreviewInspector.renderInspectorMembership(activeMatch, topicMembership, topicMembershipStatus);
    if (changed && archiveFilter.membership && archiveFilter.membership !== 'all') {
      // 归属更新后按新归属重排，同时回到原浏览位置。
      const position = captureBrowsePosition();
      render();
      restoreBrowsePosition(position).catch(() => {});
    }
  }

  function syncThresholdRange() {
    const input = document.getElementById('threshold');
    if (!input) return;
    const hasJev = lastMatches.some((m) => Number.isFinite(m.jev_rerank_score)) || !!lastRecipe?.config?.jevRerank;
    const nextMax = hasJev ? 100 : 35;
    input.max = String(nextMax);
    if (Number(input.value) > nextMax) {
      input.value = String(nextMax);
      const label = document.getElementById('threshold-val');
      if (label) label.textContent = input.value;
      if (archiveFilter.minScore != null && archiveFilter.minScore > nextMax) {
        archiveFilter.minScore = nextMax;
      }
    }
  }

  function restoreState(state) {
    if (busy) throw new Error('已有搜索正在进行，请稍候再返回搜索');
    if (state?.library !== SearchRecipe.normalize(eagle.library.path)) state = null;
    lastMatches = state?.matches.slice() || [];
    fixedResultScope = !!state?.fixedResultScope;
    setInspirationScope(!!state?.inspirationScope);
    resultSession = state?.resultSession ?? null;
    lastQuery = state?.query || '';
    lastRecipe = state?.recipe ? SearchRecipe.clone(state.recipe) : null;
    Object.assign(view, state?.view || { sortBy: 'sim', minDur: 0, grouped: false });
    newKeys = new Set(state?.addedKeys || []);
    archiveTime = SearchRecipe.clone(state?.time || { mode: 'all' });
    archiveFilter = { ...filterDefaults, ...state?.filter };
    SearchRecipe.writeTime(archiveTime);
    syncThresholdRange();
    const threshold = state?.threshold ?? archiveFilter.minScore ?? Config.get().threshold;
    document.getElementById('threshold').value = threshold;
    document.getElementById('threshold-val').textContent = threshold;
    selectedIdx = new Set(state?.selected || []);
    setPhase('');
    render();
  }

  function pruneMissingVideos(inventory) {
    ThumbLoader.resetCache();
    if (typeof ThumbDiskCache !== 'undefined') ThumbDiskCache.prune(inventory);
    const state = captureState();
    if (ArchiveStore.reconcileVideoReferences(state, inventory)) state.selected = [];
    restoreState(state);
  }

  async function loadResults(matches, query, recipe = null, savedView = null, addedKeys = [], time = { mode: 'all' }, filter = { query: '', source: 'all' }, options = {}) {
    if (options.shouldApply && !options.shouldApply()) return null;
    cancelUserSearch();
    if (busy) throw new Error('已有搜索正在进行，请稍候再打开主题');
    const library = eagle.library.path;
    setBusy(true);
    try {
      const pathMap = await Bridge.refreshPathMap();
      if (filter.membership && filter.membership !== 'all') await TopicRelations.ensure().catch((error) => Dom.toast(error.message, true));
      if (options.shouldApply && !options.shouldApply()) return null;
      if (library !== eagle.library.path) throw new Error('素材库已切换，请重新打开主题');
      const byId = Bridge.cachedIdMap?.() || new Map([...pathMap.values()].map((item) => [item.id, item]));
      const resolved = (Array.isArray(matches) ? matches : []).map((match) => {
        const item = byId.get(match.eagleItemId);
        return item ? { ...match, video_path: item.filePath, video_name: item.name } : match;
      });
      const isCurrent = () => library === eagle.library.path && (!options.shouldApply || options.shouldApply());
      if (!isCurrent()) return null;
      resultSession = options.cacheScope ? Symbol() : null;
      lastMatches = resolved;
      fixedResultScope = !!options.cacheScope;
      setInspirationScope(!!options.inspirationScope);
      lastQuery = query || '';
      lastRecipe = recipe;
      archiveTime = SearchRecipe.clone(time);
      archiveFilter = { ...filterDefaults, ...filter };
      newKeys = new Set(addedKeys);
      if (savedView) Object.assign(view, savedView);
      if (options.cacheScope) syncThresholdRange();
      selectedIdx.clear();
      render();
      return lastMatches.length;
    } finally { setBusy(false); }
  }

  /* ---------- 供 plugin.js 取数据 ---------- */
  function replaceResults(matches, addedKeys = []) {
    if (busy) throw new Error('已有搜索正在进行，请稍候再整理主题');
    const selectedKeys = new Set((getSelectedMatches() || []).map(ArchiveStore.sceneKey));
    lastMatches = matches.slice();
    newKeys = new Set(addedKeys);
    selectedIdx = new Set(lastMatches.map((match, index) => selectedKeys.has(ArchiveStore.sceneKey(match)) ? index : -1)
      .filter((index) => index >= 0));
    render();
  }

  function getSelectedMatches() {
    if (selectedIdx.size === 0) return null;
    return [...selectedIdx].sort((a, b) => a - b).map((i) => lastMatches[i]).filter(Boolean);
  }

  function clearSelection() {
    selectionAnchor = null;
    selectedIdx.clear();
    el.results.querySelectorAll('.card.selected').forEach((card) => {
      card.classList.remove('selected');
      card.querySelector('.pick').checked = false;
    });
    notifySelection();
  }

  function getAllMatches() {
    return displayList.map((i) => lastMatches[i]);
  }

  function getLastQuery() {
    return lastQuery;
  }

  function getActiveMatch() {
    return activeMatch;
  }

  return {
    bindDom, run, refine, setRefinementWeight, runVisual, runFeedback, runSequence, exampleFromMatch, runFrameText, runHybrid, setView, findLibraryIndexes, loadResults, captureState, restoreState, pruneMissingVideos,
    thumbFrame, redraw: () => render(true), dataset: () => lastMatches,
    configureThumbnailCache: (cfg) => ThumbLoader.configure(cfg),
    retryThumbnails: () => ThumbLoader.retryFailed(),
    clearThumbnailCache() { ThumbLoader.resetCache(); render(); },
    setSelectionHandler, setFolderExcludeHandler, setFolderExcludeDisabled, replaceResults, captureBrowsePosition, restoreBrowsePosition, refreshTopicMembership,
    getSelectedMatches, clearSelection, getAllMatches, getLastQuery, getActiveMatch, openPreviewByKey,
    refreshTags() { renderShotTagChips(); if (activeMatch) PreviewInspector.renderPreviewTags(activeMatch, el.previewTags); },
    refreshFolders() { if (activeMatch) renderPreviewFolders(activeMatch); },
    hasResults: () => displayList.length > 0,
    setServiceState, setIndexSummary, refreshWelcome: () => refreshWelcome(),
    getRawMatches: () => lastMatches.slice(),
    getResultSession: () => resultSession,
    getRecipe: () => lastRecipe && SearchRecipe.clone(lastRecipe),
    getView: () => ({ ...view }),
    getArchiveFilter: () => ({ ...archiveFilter }),
    getArchiveTime: () => SearchRecipe.clone(archiveTime),
    hasInspirationScope: () => inspirationScope,
    setScopeFilter(paths, library, overrideResultScope = true) {
      sessionScope = { library, paths: paths == null ? null : new Set(paths) };
      if (overrideResultScope) {
        fixedResultScope = false;
        setInspirationScope(false);
      }
      render();
    },
    setArchiveFilter(filter) {
      filter = { ...filterDefaults, ...filter };
      if (!['all', 'manual', 'auto'].includes(filter.source) || typeof filter.query !== 'string'
          || typeof filter.tags !== 'string' || !['all', 'landscape', 'portrait', 'square', 'unknown'].includes(filter.orientation)
          || (filter.maxDur !== null && (!Number.isFinite(filter.maxDur) || filter.maxDur < 0))) throw new Error('片段查找条件无效');
      if (!['all', 'collected', 'uncollected'].includes(filter.membership)
          || ![0, 1, 3, 5].includes(filter.videoLimit) || !Number.isInteger(filter.queryHits)
          || filter.queryHits < 0 || filter.queryHits > 8
          || typeof filter.dedupFiles !== 'boolean') throw new Error('片段筛选条件无效');
      if (filter.maxDur !== null && filter.maxDur < view.minDur) throw new Error('片段时长上限不能小于下限');
      if (filter.minAesthetic != null && (!Number.isFinite(filter.minAesthetic) || filter.minAesthetic < 0 || filter.minAesthetic > 100)) throw new Error('最低美学分应在 0～100 之间');
      if (filter.minScore != null && (!Number.isFinite(filter.minScore) || filter.minScore < 0)) throw new Error('请输入有效的非负阈值');
      if (filter.scopePaths != null && (!Array.isArray(filter.scopePaths) || !filter.scopePaths.every((path) => typeof path === 'string'))) throw new Error('文件夹范围无效');
      if (JSON.stringify(archiveFilter) === JSON.stringify(filter)) return;
      archiveFilter = filter;
      render();
    },
    replay, prepareBatch, replayBatch, probe, cancel, getPhase: () => phase, isBusy: () => busy,
    isCancellable: () => busy && !!activeRequest,
    cancelUserSearch,
    pausePreview() { closePreview(); stopHoverPreview(); },
    captureCover, captureFrame, stepPreviewFrame, getPreviewSourceFrame,
    loadThumbnail: (img, url, onError) => ThumbLoader.load(img, url, onError),
    setArchiveTime(time) {
      SearchRecipe.bounds(time);
      if (JSON.stringify(archiveTime) === JSON.stringify(time)) return;
      archiveTime = SearchRecipe.clone(time);
      selectedIdx.clear();
      render();
    },
  };
})();

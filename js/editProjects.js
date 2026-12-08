/* 剪辑项目工作区：按 Eagle 素材库隔离，管理项目主题、持久化搜索缓存、默认筛选偏好、参考池与灵感抽取。 */
const EditProjects = (() => {
  const $ = (id) => document.getElementById(id);
  const MAX_SEARCH_CACHE = 30;
  const CACHE_GROUP_PREVIEW_LIMIT = 3;
  const DEFAULT_INSPIRATION_COUNT = 20;
  const INSPIRATION_COUNT_OPTIONS = [10, 20, 30, 50, 80, 100];
  const CACHE_CATEGORIES = [
    { key: 'text', label: '文本搜索', badge: '文本' },
    { key: 'frame', label: '画面找相似', badge: '画面' },
    { key: 'continuation', label: '接续画面', badge: '接续' },
    { key: 'hybrid', label: '混合检索', badge: '混合' },
    { key: 'feedback', label: '样例 / 参考池', badge: '样例' },
    { key: 'sequence', label: '时序检索', badge: '时序' },
    { key: 'clipboard', label: '剪贴板图片', badge: '剪贴板' },
    { key: 'other', label: '其他检索', badge: '检索' },
  ];
  const CACHE_CATEGORY_BY_KEY = new Map(CACHE_CATEGORIES.map((c) => [c.key, c]));
  let scope,
    library = '',
    state,
    wide = null,
    drawing = false,
    contextTopic = null,
    activeSearchCacheId = null,
    cachedResultSession = null,
    activeTab = 'overview';
  let filename = null,
    cacheDir = null,
    readError = null;
  let signalTimer = null,
    pendingSignals = false;
  let pageRender = 0;
  let projectSwitch = 0;
  const memorySnapshots = new Map();
  const collapsedProjects = new Set();
  const cacheFilterByProject = new Map();
  const collapsedCacheGroups = new Set();
  const expandedCacheGroups = new Set();
  const listeners = new Set();

  function emitChange() {
    for (const fn of listeners) {
      try { fn(); } catch (error) { console.warn('[EditProjects] listener error', error); }
    }
    if (typeof WarehouseNavigation !== 'undefined') WarehouseNavigation.refresh();
  }

  function normalizeProject(raw) {
    const p = raw && typeof raw === 'object' ? raw : {};
    if (!Array.isArray(p.topics)) p.topics = [];
    if (!p.signals || typeof p.signals !== 'object') p.signals = {};
    if (!Array.isArray(p.queries)) p.queries = [];
    if (!Array.isArray(p.queryCounts)) p.queryCounts = [];
    if (!Array.isArray(p.seen)) p.seen = [];
    if (!Array.isArray(p.searches)) p.searches = [];
    if (!p.defaults || typeof p.defaults !== 'object') p.defaults = {};
    if (!p.createdAt) p.createdAt = Date.now();
    return p;
  }

  function load() {
    const key = SearchRecipe.normalize(eagle.library.path);
    if (state && library === key) return state;
    flushSignals();
    let saved = null,
      file = null,
      dir = null;
    readError = null;
    try {
      if (typeof require === 'function' && Config.pluginPath()) {
        const fs = require('fs'),
          path = require('path'),
          hash = require('crypto').createHash('sha256').update(key).digest('hex');
        if (fs.existsSync && fs.renameSync && path.dirname && typeof process !== 'undefined') {
          const base = path.join(Config.pluginPath(), 'projects');
          file = path.join(base, hash + '.json');
          dir = path.join(base, hash + '-cache');
          if (fs.existsSync(file)) saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        }
      }
      if (!file) saved = JSON.parse(localStorage.getItem('edit-projects:' + key) || 'null');
      if (saved && (!Array.isArray(saved.projects) || !saved.clicks)) throw new Error('项目文件格式不正确');
    } catch (error) {
      saved = null;
      readError = error;
      console.warn('项目数据读取失败', error.message);
    }
    filename = file;
    cacheDir = dir;
    library = key;
    state = saved || { selected: '', projects: [], clicks: {} };
    state.projects = state.projects.map(normalizeProject);
    wide = null;
    contextTopic = null;
    activeSearchCacheId = null;
    cachedResultSession = null;
    cacheFilterByProject.clear();
    collapsedCacheGroups.clear();
    expandedCacheGroups.clear();
    return state;
  }

  function save() {
    if (readError) throw new Error('项目数据未能读取：' + readError.message);
    const json = JSON.stringify(state);
    if (!filename) localStorage.setItem('edit-projects:' + library, json);
    else writeProjectFile(filename, json);
    clearTimeout(signalTimer);
    signalTimer = null;
    pendingSignals = false;
  }

  function writeProjectFile(target, json) {
    const fs = require('fs');
    fs.mkdirSync(require('path').dirname(target), { recursive: true });
    const tmp = target + '.' + process.pid + '.tmp';
    try {
      fs.writeFileSync(tmp, json, 'utf8');
      fs.renameSync(tmp, target);
    } catch (error) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* 保留写入错误 */ }
      throw error;
    }
  }

  function writeSnapshot(searchId, matches) {
    if (!/^[\w-]+$/.test(searchId || '')) throw new Error('搜索记录标识无效');
    if (!cacheDir) {
      memorySnapshots.set(library + ':' + searchId, SearchRecipe.clone(matches));
      return;
    }
    writeProjectFile(require('path').join(cacheDir, searchId + '.json'), JSON.stringify({ matches }));
  }

  function readSnapshot(searchId) {
    if (!/^[\w-]+$/.test(searchId || '')) return null;
    const memKey = library + ':' + searchId;
    if (memorySnapshots.has(memKey)) return SearchRecipe.clone(memorySnapshots.get(memKey));
    if (!cacheDir) return null;
    try {
      const fs = require('fs'),
        path = require('path');
      const target = path.join(cacheDir, searchId + '.json');
      if (!fs.existsSync(target)) return null;
      const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
      return Array.isArray(parsed?.matches) ? parsed.matches : null;
    } catch (error) {
      console.warn('[EditProjects] 读取搜索缓存快照失败', error.message);
      return null;
    }
  }

  function deleteSnapshot(searchId) {
    if (!/^[\w-]+$/.test(searchId || '')) return;
    memorySnapshots.delete(library + ':' + searchId);
    if (!cacheDir) return;
    try {
      const fs = require('fs'),
        path = require('path');
      const target = path.join(cacheDir, searchId + '.json');
      if (fs.existsSync(target)) fs.unlinkSync(target);
    } catch { /* 忽略残留清理失败 */ }
  }

  function flushSignals() {
    if (pendingSignals) save();
  }

  function scheduleSignalSave() {
    pendingSignals = true;
    if (signalTimer !== null) return;
    signalTimer = setTimeout(() => {
      signalTimer = null;
      try { flushSignals(); }
      catch (error) { Dom.toast('项目行为保存失败：' + error.message, true); }
    }, 400);
  }

  function project(id = null) {
    const s = load();
    const target = id == null ? s.selected : id;
    return s.projects.find((p) => p.id === target) || null;
  }

  function listProjects() {
    return load().projects.slice();
  }

  function projectTopicIds() {
    const ids = new Set();
    for (const p of load().projects) {
      for (const tid of p.topics || []) ids.add(tid);
    }
    return ids;
  }

  function identity() {
    const p = project();
    return p ? library + '/' + p.id : null;
  }

  function attach(id, projectId = null) {
    const p = project(projectId);
    if (p && !p.topics.includes(id)) {
      p.topics.push(id);
      save();
      emitChange();
    }
  }

  function signals(matches, kind) {
    const p = project();
    if (!p) return;
    let changed = false;
    for (const m of matches) {
      const item = Bridge.itemForPath(m.video_path);
      if (!item || (m.eagleItemId && m.eagleItemId !== item.id)) continue;
      const ex = Search.exampleFromMatch(m),
        key = ArchiveStore.sceneKey({ ...m, eagleItemId: item.id });
      const rec = p.signals[key] || (p.signals[key] = { example: ex });
      rec.example = ex;
      rec.videoName = m.video_name || item.name || '';
      rec.folders = item.folders || [];
      if (kind === 'reference' || kind === 'score') rec.ignored = false;
      if (Number.isFinite(m.fps) && m.fps > 0) rec.fps = m.fps;
      if (kind === 'score') rec.score = Number(m.manualScore.value);
      else rec[kind] = (rec[kind] || 0) + 1;
      rec.at = Date.now();
      changed = true;
    }
    if (!changed) return;
    if (kind === 'preview' || kind === 'drag') scheduleSignalSave();
    else save();
    if (document.body.dataset.page === 'project') renderProjectPage();
  }

  function scored(additions, entry) {
    if (!project()) return;
    const keys = new Set(additions.map((a) => ArchiveStore.sceneKey(a.match)));
    signals(
      entry.matches.filter((m) => m.manualScore && keys.has(ArchiveStore.sceneKey(m))),
      'score'
    );
  }

  const positive = (r) =>
    !!r && !r.ignored && (r.score == null ? !!r.pinnedRef || !!r.reference || r.drag >= 3 || r.preview >= 5 : r.score >= 4);

  function folderClick(id) {
    load();
    state.clicks[id] = (state.clicks[id] || 0) + 1;
    save();
  }

  function folderSuggestions(roots, choose) {
    const box = $('folder-suggestions');
    if (!box) return;
    load();
    const rank = new Map(Object.entries(state.clicks));
    try {
      const path = require('path'),
        fs = require('fs');
      const hash = require('crypto')
        .createHash('sha256')
        .update(path.normalize(eagle.library.path).toLowerCase())
        .digest('hex');
      const file = path.join(require('os').homedir(), '.eagle-quickrail', hash + '.json');
      if (fs.existsSync(file)) {
        const data = JSON.parse(fs.readFileSync(file, 'utf8')),
          today = Math.floor(Date.now() / 86400000);
        for (const [day, counts] of Object.entries(data.days || {}))
          if (+day <= today && +day > today - 30)
            for (const [id, n] of Object.entries(counts)) rank.set(id, (rank.get(id) || 0) + n);
      }
    } catch (e) {
      console.warn('[项目] 读取快捷轨近期目录失败', e.message);
    }
    for (const rec of Object.values(project()?.signals || {}))
      if (positive(rec)) for (const id of rec.folders || []) rank.set(id, (rank.get(id) || 0) + 2);
    const names = new Map();
    function visit(nodes) {
      for (const n of nodes) {
        names.set(n.id, n.name);
        if (n.children?.length) visit(n.children);
      }
    }
    visit(roots);
    box.replaceChildren(
      ...[...rank]
        .filter(([id]) => names.has(id))
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([id]) =>
          Dom.h('button', {
            type: 'button',
            text: names.get(id),
            title: '勾选常用文件夹',
            onclick: () => {
              folderClick(id);
              choose(id);
            },
          })
        )
    );
  }

  const archive = () => ArchiveStore.open(Config.pluginPath(), eagle.library.path);

  function newId() {
    try { return require('crypto').randomUUID(); }
    catch { return 'p-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
  }

  /* ---------- 项目默认筛选偏好（Project Defaults） ---------- */
  function applyProjectDefaults(p) {
    const d = p?.defaults || {};
    const minDur = Number.isFinite(d.minDur) && d.minDur >= 0 ? d.minDur : 0;
    const minAesthetic = Number.isFinite(d.minAesthetic) && d.minAesthetic >= 0 && d.minAesthetic <= 100 ? d.minAesthetic : null;
    const videoLimit = [0, 1, 3, 5].includes(d.videoLimit) ? d.videoLimit : 0;
    const dedupFiles = typeof d.dedupFiles === 'boolean' ? d.dedupFiles : true;
    const filter = Search.getArchiveFilter();
    const maxDur = filter.maxDur != null && filter.maxDur >= minDur ? filter.maxDur : null;
    Search.setArchiveFilter({ ...filter, minAesthetic, videoLimit, dedupFiles, maxDur });
    Search.setView({ minDur });
    const countSelect = $('project-inspiration-count');
    if (countSelect) {
      const savedCount = normalizeInspirationCount(d.inspirationCount);
      countSelect.value = INSPIRATION_COUNT_OPTIONS.includes(savedCount) ? String(savedCount) : String(DEFAULT_INSPIRATION_COUNT);
    }
    syncSearchControls();
  }

  function syncSearchControls() {
    const view = Search.getView();
    const filter = Search.getArchiveFilter();
    const fields = {
      'view-sort': view.sortBy, 'view-min-dur': view.minDur, 'topic-scene-query': filter.query,
      'topic-scene-source': filter.source, 'result-tags': filter.tags, 'result-membership': filter.membership,
      'result-max-dur': filter.maxDur, 'result-aesthetic-min': filter.minAesthetic,
      'result-video-limit': filter.videoLimit, 'result-query-hits': filter.queryHits,
    };
    for (const [id, value] of Object.entries(fields)) $(id).value = value ?? '';
    $('view-grouped').checked = view.grouped;
    $('result-dedup-files').checked = filter.dedupFiles;
    SearchRecipe.writeTime(Search.getArchiveTime());
    $('result-filter-error').textContent = '';
  }

  function updateProjectDefaults(projectId, patch) {
    const p = project(projectId);
    if (!p) return;
    p.defaults = { ...(p.defaults || {}), ...patch };
    save();
    if (p.id === state.selected) applyProjectDefaults(p);
    renderProjectPage();
  }

  /* ---------- 搜索缓存记录（类似 AI 历史对话） ---------- */
  function kindLabel(kind) {
    const map = { text: '文本', visual: '以图', hybrid: '混合', feedback: '样例', sequence: '时序' };
    return map[kind] || '检索';
  }

  function cacheCategory(rec) {
    const kind = rec?.kind || rec?.recipe?.kind || 'text';
    const payload = rec?.recipe?.payload || {};
    const raw = String(rec?.query || rec?.label || '');
    if (kind === 'visual') {
      if (payload.continuation || raw.startsWith('接续「')) return CACHE_CATEGORY_BY_KEY.get('continuation');
      if (payload.source_frame != null || payload.source_video_path || payload.video_path || raw.startsWith('画面「')) {
        return CACHE_CATEGORY_BY_KEY.get('frame');
      }
      return CACHE_CATEGORY_BY_KEY.get('clipboard');
    }
    return CACHE_CATEGORY_BY_KEY.get(kind) || CACHE_CATEGORY_BY_KEY.get('other');
  }

  function cacheThumbSrc(rec) {
    const raw = rec?.recipe?.payload?.image_base64;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^data:image\/(?:png|jpe?g|webp|gif|bmp);base64,/i.test(trimmed)) return trimmed;
    if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed) && trimmed.length > 64) return 'data:image/jpeg;base64,' + trimmed;
    return null;
  }

  function recordSearchCache(detail) {
    const p = project();
    const r = detail?.recipe;
    if (!p || !r || detail.project !== identity()) return;
    contextTopic = null;
    const kind = r.kind || 'text';
    const rawQuery = (r.query || Search.getLastQuery() || '').trim();
    const matches = Search.dataset();
    const label = rawQuery || `${kindLabel(kind)}搜索`;
    const now = Date.now(), recipeKey = JSON.stringify(r);
    const existing = p.searches.find((s) => !s.customLabel && JSON.stringify(s.recipe) === recipeKey);
    const record = {
      ...(existing || { id: newId(), label, query: rawQuery, kind, pinned: false, customLabel: false, createdAt: now }),
      count: matches.length, color: null, colorFilter: null, updatedAt: now, recipe: SearchRecipe.clone(r),
      view: Search.getView(), filter: Search.getArchiveFilter(), time: Search.getArchiveTime(),
    };
    const previousQueries = p.queries, previousCounts = p.queryCounts;
    if (['text', 'hybrid', 'sequence'].includes(kind) && rawQuery) {
      const counts = new Map(p.queryCounts);
      counts.set(rawQuery, (counts.get(rawQuery) || 0) + 1);
      p.queries = [rawQuery, ...p.queries.filter((x) => x !== rawQuery)].slice(0, 100);
      p.queryCounts = p.queries.map((query) => [query, counts.get(query) || 1]);
    }
    try { saveSearchRecord(p, record, matches); }
    catch (error) { p.queries = previousQueries; p.queryCounts = previousCounts; throw error; }
    markActiveCache(record);
  }

  function saveSearchRecord(p, rec, matches = null) {
    const previous = p.searches;
    const sorted = [rec, ...previous.filter((s) => s.id !== rec.id)]
      .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt);
    let unpinned = 0;
    const kept = sorted.filter((item) => item.pinned || ++unpinned <= MAX_SEARCH_CACHE);
    const keptIds = new Set(kept.map((item) => item.id));
    const oldSnapshot = matches && previous.some((s) => s.id === rec.id) ? readSnapshot(rec.id) : null;
    if (matches) writeSnapshot(rec.id, matches);
    p.searches = kept;
    try { save(); }
    catch (error) {
      p.searches = previous;
      if (matches) {
        try {
          if (oldSnapshot) writeSnapshot(rec.id, oldSnapshot);
          else deleteSnapshot(rec.id);
        } catch (rollbackError) { console.warn('[EditProjects] 恢复原搜索快照失败', rollbackError); }
      }
      throw error;
    }
    for (const item of sorted) {
      if (!keptIds.has(item.id)) deleteSnapshot(item.id);
    }
  }

  function getActiveSearchCacheId() {
    return activeSearchCacheId && cachedResultSession === Search.getResultSession()
      && document.body.dataset.topic !== 'true' ? activeSearchCacheId : null;
  }

  function markActiveCache(rec) {
    activeSearchCacheId = rec.id;
    cachedResultSession = Search.getResultSession();
    syncContextBanner();
    emitChange();
  }

  async function displaySearchCache(p, rec, matches) {
    const stillCurrent = () => project() === p && p.searches.some((item) => item.id === rec.id);
    if (!stillCurrent()) throw new Error('项目或搜索记录已切换');
    Warehouse.showDetached();
    const applied = await Search.loadResults(
      matches,
      rec.query || rec.label,
      rec.recipe ? SearchRecipe.clone(rec.recipe) : null,
      rec.view ? { ...rec.view } : null,
      [],
      rec.time ? SearchRecipe.clone(rec.time) : { mode: 'all' },
      rec.filter ? { ...rec.filter } : { query: '', source: 'all' },
      { cacheScope: true, shouldApply: stillCurrent }
    );
    if (applied === null || !stillCurrent()) return;
    if ($('query')) $('query').value = rec.query || '';
    syncSearchControls();
    if (rec.colorFilter) ShotTools.restoreCachedColor(rec.colorFilter);
    const threshold = Search.getArchiveFilter().minScore ?? rec.recipe?.config?.threshold ?? Config.get().threshold;
    $('threshold').value = threshold;
    $('threshold-val').textContent = $('threshold').value;
    markActiveCache(rec);
  }

  async function openSearchCache(projectId, searchId) {
    if (Search.isBusy() || FrameSearch.isBusy() || drawing) throw new Error('请等待本次检索完成');
    const p = project(projectId);
    const rec = p?.searches.find((s) => s.id === searchId);
    if (!rec) throw new Error('该搜索记录已不存在');
    if (state.selected !== p.id && !await switchTo(p.id, { clearSearch: false })) return;
    const matches = readSnapshot(rec.id);
    if (!matches) throw new Error('搜索快照已失效，请在项目的搜索缓存中选择「重搜」');
    await displaySearchCache(p, rec, matches);
  }

  async function refreshSearchCache(projectId, searchId) {
    if (Search.isBusy() || FrameSearch.isBusy() || drawing) throw new Error('请等待本次检索完成');
    const p = project(projectId);
    const rec = p?.searches.find((s) => s.id === searchId);
    if (!p || !rec) throw new Error('搜索记录不存在');
    if (!rec.recipe) throw new Error('该搜索记录缺少可重放条件');
    if (state.selected !== p.id && !await switchTo(p.id, { clearSearch: false })) return;
    if (project() !== p) throw new Error('项目已切换');
    const dataset = Search.dataset(), page = document.body.dataset.page, topic = Warehouse.currentEntry();
    const current = () => project() === p && p.searches.includes(rec) && Search.dataset() === dataset
      && document.body.dataset.page === page && Warehouse.currentEntry() === topic;
    const { matches } = await Search.replay(rec.recipe, { refreshCache: true });
    if (!current()) throw new Error('项目或搜索记录已切换');
    const colorFilter = rec.colorFilter ? await ShotTools.refreshCachedColor(rec.colorFilter, matches, current) : null;
    if (!current()) throw new Error('项目或搜索记录已切换');
    const refreshed = { ...rec, colorFilter, count: matches.length, updatedAt: Date.now() };
    saveSearchRecord(p, refreshed, matches);
    await displaySearchCache(p, refreshed, matches);
  }

  function togglePinSearch(projectId, searchId) {
    const p = project(projectId);
    const rec = p?.searches.find((s) => s.id === searchId);
    if (!rec) return;
    saveSearchRecord(p, { ...rec, pinned: !rec.pinned });
    syncContextBanner();
    emitChange();
    if (document.body.dataset.page === 'project') renderProjectPage();
  }

  function renameSearch(projectId, searchId, nextLabel) {
    const p = project(projectId);
    const rec = p?.searches.find((s) => s.id === searchId);
    const trimmed = String(nextLabel || '').trim();
    if (!rec || !trimmed) return;
    rec.label = trimmed;
    rec.customLabel = true;
    save();
    emitChange();
    if (document.body.dataset.page === 'project') renderProjectPage();
  }

  function deleteSearch(projectId, searchId) {
    const p = project(projectId);
    if (!p) return;
    const previous = p.searches;
    p.searches = previous.filter((s) => s.id !== searchId);
    try { save(); } catch (error) { p.searches = previous; throw error; }
    deleteSnapshot(searchId);
    if (activeSearchCacheId === searchId) activeSearchCacheId = null;
    syncContextBanner();
    emitChange();
    if (document.body.dataset.page === 'project') renderProjectPage();
  }

  /* ---------- 项目生命周期 ---------- */
  async function switchTo(id, { openPage = false, clearSearch = true, resetScope = false } = {}) {
    if (Search.isBusy() || FrameSearch.isBusy() || drawing) throw new Error('请等待本次检索完成');
    load();
    const targetId = id || '';
    if (targetId && !state.projects.some((p) => p.id === targetId)) throw new Error('项目不存在');
    const switching = targetId !== state.selected;
    const token = ++projectSwitch, sourceLibrary = library;
    if (clearSearch || (switching && targetId)) {
      Warehouse.showDetached();
      Search.restoreState(null);
      $('query').value = '';
      activeSearchCacheId = null;
    } else if (!openPage && document.body.dataset.page === 'project') {
      Warehouse.showDetached();
    }
    const previous = state.selected;
    state.selected = targetId;
    try { save(); } catch (error) { state.selected = previous; throw error; }
    if (switching) {
      $('project-search-input').value = '';
      activeSearchCacheId = null;
    }
    wide = null;
    contextTopic = null;
    if (resetScope && !targetId) {
      scope?.resetSearchScope({ restore: false });
    } else {
      scope?.resetSearchScope({ restore: true });
      const current = () => projectSwitch === token && SearchRecipe.normalize(eagle.library.path) === sourceLibrary;
      if (scope) await scope.applySessionScope(Config.get(), scope.scopeContext(), current, null, false);
      if (!current()) return false;
    }
    if (switching || targetId) applyProjectDefaults(project());
    syncContextBanner();
    if (openPage && targetId) await openProjectPage(targetId);
    else if (!openPage && document.body.dataset.page === 'project') hideProjectPage();
    emitChange();
    return true;
  }

  function switchToAll() {
    return switchTo('', { openPage: false, clearSearch: false, resetScope: true });
  }

  function openScopeDialog() {
    return scope?.openScopeDialog();
  }

  async function createProject(name, { openPage = true } = {}) {
    const trimmed = String(name || '').trim();
    if (!trimmed) throw new Error('请输入项目名称');
    if (Search.isBusy() || FrameSearch.isBusy() || drawing) throw new Error('请等待本次检索完成');
    load();
    if (state.projects.some((p) => p.name === trimmed)) throw new Error(`已存在同名项目「${trimmed}」`);
    const id = newId();
    const p = normalizeProject({ id, name: trimmed });
    state.projects.unshift(p);
    collapsedProjects.delete(id);
    try { await switchTo(id, { openPage, clearSearch: true }); }
    catch (error) {
      if (state.selected !== id && project(id) === p) state.projects = state.projects.filter((item) => item !== p);
      throw error;
    }
    return p;
  }

  async function promptCreateProject() {
    const input = Dom.h('input', { type: 'text', placeholder: '例如：混剪、夏日旅拍、人物合集…', value: '' });
    const confirmed = await Dom.confirm({
      title: '新建剪辑项目',
      body: ['项目会独立保存搜索范围、历史搜索缓存、专属主题与参考镜头。', input],
      confirmText: '创建项目',
    });
    if (!confirmed) return null;
    return createProject(input.value, { openPage: true });
  }

  async function promptRenameProject(id) {
    const p = project(id);
    if (!p) return;
    const input = Dom.h('input', { type: 'text', value: p.name });
    const confirmed = await Dom.confirm({
      title: '重命名项目',
      body: [input],
      confirmText: '保存',
    });
    if (!confirmed) return;
    if (project(id) !== p) throw new Error('素材库或项目已切换');
    const trimmed = input.value.trim();
    if (!trimmed) throw new Error('项目名称不能为空');
    if (state.projects.some((x) => x.id !== p.id && x.name === trimmed)) throw new Error(`已存在同名项目「${trimmed}」`);
    p.name = trimmed;
    save();
    syncContextBanner();
    emitChange();
    if (document.body.dataset.page === 'project') renderProjectPage();
  }

  async function deleteProject(id) {
    const p = project(id);
    if (!p) return;
    const confirmed = await Dom.confirm({
      title: `删除项目「${p.name}」`,
      body: [
        '将删除该项目记录及其临时搜索缓存。',
        '项目内已保存的正式主题仍保留在公共主题库中，不会删除任何 Eagle 素材。',
      ],
      confirmText: '删除项目',
      danger: true,
    });
    if (!confirmed) return;
    if (project(id) !== p) throw new Error('素材库或项目已切换');
    if (Search.isBusy() || FrameSearch.isBusy() || drawing) throw new Error('请等待本次检索完成');
    const previous = state.projects;
    state.projects = previous.filter((x) => x.id !== id);
    const wasSelected = state.selected === id;
    if (wasSelected) state.selected = '';
    try { save(); } catch (error) {
      state.projects = previous;
      if (wasSelected) state.selected = id;
      throw error;
    }
    for (const s of p.searches) deleteSnapshot(s.id);
    cacheFilterByProject.delete(id);
    if (wasSelected) {
      await switchTo('');
    } else {
      emitChange();
    }
    Dom.toast(`已删除项目「${p.name}」`);
  }

  async function copyTopicToProject(topicId, projectId = null) {
    const p = project(projectId);
    if (!p) throw new Error('请先选择目标项目');
    const ar = archive();
    const shouldApply = () => project(p.id) === p;
    const t = (await ar.listAsync()).entries.find((item) => item.id === topicId);
    if (!t) throw new Error('未找到要复制的主题');
    const copy = await ar.copyEntry(
      t.id,
      t.name + ' · ' + p.name,
      t.updatedAt,
      t.revision || 0,
      shouldApply
    );
    if (!shouldApply()) throw new Error('素材库或项目已切换');
    attach(copy.id, p.id);
    if (document.body.dataset.page === 'project') await renderProjectPage();
    Dom.toast(`已复制到项目「${p.name}」`);
    return copy;
  }

  function reorderTopic(projectId, topicId, targetId) {
    const p = project(projectId);
    if (!p) return;
    const from = p.topics.indexOf(topicId);
    if (from < 0) return;
    const target = p.topics.indexOf(targetId);
    if (target < 0 || from === target) return;
    p.topics.splice(from, 1);
    p.topics.splice(target, 0, topicId);
    save();
    emitChange();
    if (document.body.dataset.page === 'project') renderProjectPage();
  }

  function removeTopicFromProject(projectId, topicId) {
    const p = project(projectId);
    if (!p) return;
    p.topics = p.topics.filter((id) => id !== topicId);
    save();
    emitChange();
    if (document.body.dataset.page === 'project') renderProjectPage();
  }

  function removeFromReferencePool(projectId, sceneKey) {
    const p = project(projectId);
    if (!p || !p.signals[sceneKey]) return;
    p.signals[sceneKey].ignored = true;
    save();
    if (document.body.dataset.page === 'project') renderProjectPage();
  }

  function getReferencePool(projectId = null) {
    const p = project(projectId);
    if (!p) return [];
    return Object.entries(p.signals || {})
      .filter(([, rec]) => positive(rec))
      .map(([key, rec]) => ({ key, ...rec }))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0) || (b.at || 0) - (a.at || 0));
  }

  async function searchByReferencePool(projectId = null) {
    const p = project(projectId);
    if (!p) throw new Error('未选择项目');
    const pool = getReferencePool(p.id);
    if (!pool.length) throw new Error('参考池为空，先在结果中预览、拖出或评分挑选几个镜头');
    if (Search.isBusy() || FrameSearch.isBusy() || drawing) throw new Error('请等待本次检索完成');
    const map = await Bridge.refreshPathMap();
    const byId = new Map([...map.values()].map((it) => [it.id, it]));
    const matches = [];
    for (const rec of pool) {
      const it = rec.example?.itemId ? byId.get(rec.example.itemId) : Bridge.itemForPath(rec.example?.video_path);
      if (!it) continue;
      matches.push({ ...rec.example, eagleItemId: it.id, video_path: it.filePath });
      if (matches.length === 12) break;
    }
    if (!matches.length) throw new Error('参考池中的素材在当前库中不可用');
    if (project() !== p) throw new Error('项目或素材库已切换');
    if ($('btn-search').disabled || Search.isBusy()) throw new Error('搜索服务未就绪或正在处理其他任务');
    Warehouse.showDetached();
    applyProjectDefaults(p);
    await ExampleSearch.feedback('new', matches);
  }

  async function exportProjectTimeline(projectId = null, source = 'topics') {
    const p = project(projectId);
    if (!p) throw new Error('未选择项目');
    const matches = [];
    const seenKeys = new Set();
    if (source === 'pool') {
      const map = await Bridge.refreshPathMap();
      const byId = new Map([...map.values()].map((it) => [it.id, it]));
      for (const rec of getReferencePool(p.id)) {
        const it = rec.example?.itemId ? byId.get(rec.example.itemId) : Bridge.itemForPath(rec.example?.video_path);
        if (!it) continue;
        matches.push({
          ...rec.example,
          eagleItemId: it.id,
          video_path: it.filePath,
          video_name: it.name,
          fps: rec.fps,
          manualScore: rec.score == null ? undefined : { value: rec.score },
        });
      }
      if (!matches.length) throw new Error('参考池中没有可导出的片段');
      if (project() !== p) throw new Error('项目或素材库已切换');
      await TimelineExport.exportMatches(matches, `${p.name}-参考池`);
      return;
    }
    const ar = archive();
    const list = (await ar.listAsync()).entries;
    const byId = new Map(list.map((t) => [t.id, t]));
    const pathMap = await Bridge.refreshPathMap();
    const byItemId = new Map([...pathMap.values()].map((it) => [it.id, it]));
    for (const tid of p.topics.slice()) {
      const entry = byId.get(tid);
      if (!entry) continue;
      await ar.hydrateEntry(entry, ['matches']);
      for (const m of entry.matches || []) {
        const key = ArchiveStore.sceneKey(m);
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);
        const item = m.eagleItemId ? byItemId.get(m.eagleItemId) : Bridge.itemForPath(m.video_path);
        matches.push(item ? { ...m, video_path: item.filePath, video_name: item.name } : m);
      }
    }
    if (!matches.length) throw new Error('该项目主题下还没有可导出的片段');
    if (project() !== p) throw new Error('项目或素材库已切换');
    await TimelineExport.exportMatches(matches, `${p.name}-合集`);
  }

  /* ---------- 灵感镜头抽取 ---------- */
  function normalizeInspirationCount(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_INSPIRATION_COUNT;
    const rounded = Math.round(n);
    return rounded >= 1 ? Math.min(200, rounded) : DEFAULT_INSPIRATION_COUNT;
  }

  function setDrawing(value) {
    drawing = !!value;
    document.dispatchEvent(new CustomEvent('project-draw-busy'));
  }

  function sample(list, count) {
    const pool = list.slice();
    for (let i = 0; i < Math.min(count, pool.length); i++) {
      const j = i + Math.floor(Math.random() * (pool.length - i));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    return pool.slice(0, count);
  }

  async function draw(whole, modeOverride = null, countOverride = null) {
    if (drawing || Search.isBusy()) throw new Error('请等待本次检索完成');
    const p = project();
    if (!p) throw new Error('请先打开一个剪辑项目');
    const token = identity(),
      snapshot = Search.dataset(),
      ar = archive(),
      initialTopic = Warehouse.currentEntry();
    const preview = Search.getActiveMatch(),
      mode = modeOverride || $('project-inspiration')?.value || 'related',
      displayCount = normalizeInspirationCount(countOverride ?? $('project-inspiration-count')?.value ?? p.defaults?.inspirationCount);
    const totalQuota = Math.min(500, Math.max(100, displayCount * 5));
    const insideQuota = Math.round(totalQuota * 0.8),
      outsideQuota = totalQuota - insideQuota;
    const onResults = document.body.dataset.page === 'search';
    const controller = new AbortController();
    const valid = () =>
      !controller.signal.aborted &&
      identity() === token &&
      Search.dataset() === snapshot &&
      Warehouse.currentEntry() === initialTopic;
    const options = {
      signal: controller.signal,
      includeFileCopies: false,
      omitResultGroups: true,
      topK: Math.min(1000, Math.max(200, totalQuota)),
    };
    setDrawing(true);
    const drawBtn = $('project-draw');
    const wideBtn = $('project-draw-wide');
    if (drawBtn) { drawBtn.disabled = true; drawBtn.textContent = '正在找灵感…'; }
    if (wideBtn) wideBtn.disabled = true;
    try {
      const all = (await ar.listAsync()).entries,
        own = all.filter((t) => p.topics.includes(t.id));
      const topic = onResults && (initialTopic || (contextTopic?.dataset === snapshot && contextTopic.topic));
      const related = topic
        ? [topic, ...sample(own.filter((t) => t.id !== topic.id), 2)]
        : sample(own, 3);
      for (const t of related) await ar.hydrateEntry(t, ['matches', 'recipe']);
      const map = await Bridge.refreshPathMap(),
        byId = Bridge.cachedIdMap ? Bridge.cachedIdMap() : new Map([...map.values()].map((it) => [it.id, it]));
      const cfg = { ...Config.get(), aiEnhance: false, jevRerank: false },
        indices = await Search.findLibraryIndexes();
      if (!indices.length) throw new Error('当前库没有可用的搜索索引');
      const channels = [],
        knownScores = new Map(),
        aesthetics = new Map();
      for (const m of snapshot) {
        if (Number.isFinite(m.aesthetic_score)) aesthetics.set(ArchiveStore.sceneKey(m), m.aesthetic_score);
        if (m.manualScore) knownScores.set(ArchiveStore.sceneKey(m), m.manualScore.value);
      }
      function examples(matches, weight) {
        const positives = [];
        for (const m of matches) {
          const it = m.eagleItemId ? byId.get(m.eagleItemId) : Bridge.itemForPath(m.video_path);
          if (!it) continue;
          const rec = p.signals[ArchiveStore.sceneKey({ ...m, eagleItemId: it.id })];
          if ((rec?.score ?? m.manualScore?.value ?? 4) < 4) continue;
          positives.push({ ...Search.exampleFromMatch(m), video_path: it.filePath });
        }
        if (positives.length) channels.push({ positives: sample(positives, 8), weight });
      }
      const topicQueries = [];
      for (const t of related) {
        for (const m of t.matches || []) {
          const key = ArchiveStore.sceneKey(m);
          if (m.manualScore && !knownScores.has(key)) knownScores.set(key, m.manualScore.value);
          if (Number.isFinite(m.aesthetic_score)) aesthetics.set(key, m.aesthetic_score);
        }
        if (['text', 'hybrid'].includes(t.recipe?.kind))
          topicQueries.push({ query: t.recipe.query, weight: t === topic ? 4 : 1.5 });
        examples(t.matches || [], t === topic ? 4 : 1.5);
      }
      const refs = Object.values(p.signals)
        .filter(positive)
        .map((r) => ({ ...r.example, eagleItemId: r.example.itemId }));
      if (preview) examples([preview], 4);
      examples(sample(refs, 12), 2);
      const current = Search.getRecipe();
      if (onResults && !topic && ['text', 'hybrid'].includes(current?.kind))
        topicQueries.unshift({ query: current.query, weight: 3 });
      const frequency = new Map(p.queryCounts || []);
      topicQueries.push(
        ...sample(p.queries, 2).map((query) => ({
          query,
          weight: 1 + Math.min(0.8, Math.log2(frequency.get(query) || 1) / 4),
        }))
      );
      const used = new Set();
      for (const q of topicQueries)
        if (q.query && !used.has(q.query)) {
          used.add(q.query);
          channels.push(q);
        }
      if (!channels.length) throw new Error('先搜索一次、添加主题或挑选参考镜头，再抽灵感');
      const scopeInfo = await SearchRecipe.scopeFromConfig(cfg);
      const inside = whole ? null : (await SearchRecipe.resolveScope(scopeInfo.scope, { mode: 'all' })).paths;
      const allowed =
        scopeInfo.scope.mode === 'exclude' && !whole
          ? inside
          : scopeInfo.scope.excludeFolderIds?.length && !whole
            ? (
                await SearchRecipe.resolveScope(
                  { mode: 'all', excludeFolderIds: scopeInfo.scope.excludeFolderIds },
                  { mode: 'all' }
                )
              ).paths
            : null;
      const outside =
        inside && [...map.keys()].filter((path) => !inside.has(path) && (!allowed || allowed.has(path)));
      const pools =
        inside && outside.length
          ? [
              { paths: [...inside], limit: insideQuota },
              { paths: outside, limit: outsideQuota },
            ]
          : [{ paths: inside ? [...inside] : null, limit: totalQuota }];
      const candidates = new Map(),
        seen = new Set(p.seen);
      for (const channel of channels.sort((a, b) => b.weight - a.weight).slice(0, 3)) {
        if (!valid()) return;
        const merged = [];
        for (let i = 0; i < pools.length; i++) {
          const paths = pools[i].paths;
          if (paths && !paths.length) continue;
          const response = channel.query
            ? await Api.search(channel.query, indices, cfg.threshold, paths, cfg, options)
            : await Api.searchFeedback({ positives: channel.positives }, indices, paths, cfg, options);
          if (!response.ok || !response.data?.success) throw new Error(response.data?.error || '灵感召回失败');
          for (const m of response.data.matches || []) {
            const item = Bridge.itemForPath(m.video_path);
            if (!item) continue;
            const match = { ...m, eagleItemId: item.id },
              key = ArchiveStore.sceneKey(match);
            if ((p.signals[key]?.score ?? knownScores.get(key) ?? 4) < 4) continue;
            if (!Number.isFinite(match.aesthetic_score) && aesthetics.has(key))
              match.aesthetic_score = aesthetics.get(key);
            merged.push({ key, match, pool: i });
          }
        }
        merged.sort((a, b) => b.match.similarity - a.match.similarity);
        merged.forEach(({ key, match, pool }, rank) => {
          let c = candidates.get(key);
          if (!c) {
            c = { key, match, pool, relevance: 0 };
            candidates.set(key, c);
          }
          c.relevance += channel.weight / (10 + rank);
        });
      }
      if (!valid()) return;
      const sorted = [...candidates.values()].sort((a, b) => b.relevance - a.relevance);
      const quotas = pools.map((v) => v.limit);
      let pool = sorted.filter((c) => quotas[c.pool]-- > 0);
      let visual = new Map();
      if (mode === 'color' || mode === 'layout') {
        const references = [
          ...(preview ? [preview] : []),
          ...sample(
            related
              .flatMap((t) => t.matches || [])
              .filter((m) => (p.signals[ArchiveStore.sceneKey(m)]?.score ?? m.manualScore?.value ?? 4) >= 4),
            6
          ),
          ...sample(refs, 6),
        ];
        visual = await ShotTools.inspirationScores(
          pool.map((c) => c.match),
          references,
          mode,
          valid
        );
        if (!valid()) return;
        pool = pool.filter((c) => visual.has(c.key));
      } else if (mode === 'aesthetic') pool = pool.filter((c) => Number.isFinite(c.match.aesthetic_score));
      const compare = (a, b) =>
        Math.round(b.relevance * 200) - Math.round(a.relevance * 200) ||
        (visual.get(b.key) ?? 0) - (visual.get(a.key) ?? 0) ||
        (p.signals[b.key]?.score ?? knownScores.get(b.key) ?? 0) -
          (p.signals[a.key]?.score ?? knownScores.get(a.key) ?? 0) ||
        (b.match.aesthetic_score ?? 0) - (a.match.aesthetic_score ?? 0) ||
        b.relevance - a.relevance;
      const fresh = pool.filter((c) => !seen.has(c.key)).sort(compare);
      const older = pool
        .filter((c) => seen.has(c.key))
        .sort((a, b) => p.seen.indexOf(b.key) - p.seen.indexOf(a.key) || compare(a, b));
      const chosen = fresh.concat(older).slice(0, displayCount);
      if (!chosen.length) throw new Error('这些线索暂时没有召回相关镜头，可换参考或扩大范围');
      hideProjectPage();
      Warehouse.showDetached();
      const matches = chosen.map((c, i) => ({ ...c.match, inspiration_rank: i + 1 }));
      await Search.loadResults(matches, '项目灵感 · ' + (topic?.name || p.name), null, {
        grouped: false,
        sortBy: 'sim',
        minDur: 0,
      }, [], undefined, undefined, { inspirationScope: true });
      contextTopic = { dataset: Search.dataset(), topic };
      activeSearchCacheId = null;
      p.seen = [...new Set([...chosen.map((c) => c.key), ...p.seen])].slice(0, Math.min(300, Math.max(100, displayCount * 3)));
      save();
      syncContextBanner();
      emitChange();
    } catch (error) {
      if (error.name !== 'AbortError') throw error;
    } finally {
      setDrawing(false);
      if (drawBtn) { drawBtn.disabled = false; drawBtn.textContent = '抽一批'; }
      if (wideBtn) wideBtn.disabled = false;
    }
  }

  function consumeWide() {
    const enabled = wide !== null && wide === identity();
    wide = null;
    syncContextBanner();
    return enabled;
  }

  function enableWideOnce() {
    const p = project();
    if (!p) return;
    wide = wide ? null : identity();
    syncContextBanner();
    $('project-search-input')?.focus();
  }

  /* ---------- 项目上下文提示条（搜索页顶栏下方） ---------- */
  function syncContextBanner() {
    const bar = $('project-context-bar');
    if (!bar) return;
    const p = project();
    const wideEnabled = !!wide && wide === identity();
    $('project-wide')?.setAttribute('aria-pressed', String(wideEnabled));
    const show = !!p && document.body.dataset.page === 'search';
    bar.classList.toggle('hidden', !show);
    if (!show) return;
    const cacheId = getActiveSearchCacheId();
    const cached = cacheId ? p.searches.find((s) => s.id === cacheId) : null;
    const nameBtn = $('project-context-name');
    if (nameBtn) nameBtn.textContent = p.name;
    const badge = $('project-context-badge');
    if (badge) {
      if (wideEnabled) badge.textContent = '本次搜索将使用全库';
      else if (cached) badge.textContent = `缓存 · ${cached.label}（${cached.count} 镜头）`;
      else badge.textContent = $('btn-scope')?.textContent ? `范围：${$('btn-scope').textContent}` : '项目工作区';
    }
    const refreshBtn = $('project-context-refresh');
    if (refreshBtn) refreshBtn.classList.toggle('hidden', !cached);
  }

  /* ---------- 项目概览主页（#project-page） ---------- */
  function hideProjectPage() {
    const page = $('project-page');
    if (page) page.classList.add('hidden');
    if (document.body.dataset.page === 'project') document.body.dataset.page = 'search';
  }

  async function openProjectPage(id = null, tab = null) {
    load();
    const targetId = id || state.selected;
    if (!targetId) return;
    if (state.selected !== targetId) {
      if (!await switchTo(targetId, { openPage: false, clearSearch: false })) return;
    }
    Warehouse.leaveForProject();
    if (tab) activeTab = tab;
    if ($('warehouse-page')) $('warehouse-page').classList.add('hidden');
    if ($('project-page')) $('project-page').classList.remove('hidden');
    document.body.dataset.page = 'project';
    syncContextBanner();
    await renderProjectPage();
    emitChange();
  }

  function formatRelative(ts) {
    if (!ts) return '';
    const diff = Math.max(0, Date.now() - ts);
    if (diff < 60000) return '刚刚';
    if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
    if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`;
    const d = new Date(ts);
    return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function runSafe(fn) {
    return () => Promise.resolve().then(fn).catch((e) => Dom.toast(e.message, true));
  }

  function renderCacheItem(p, rec) {
    const cat = cacheCategory(rec);
    const row = Dom.h('div', {
      className: 'project-cache-item' + (rec.pinned ? ' pinned' : ''),
      dataset: { cacheId: rec.id, cacheCategory: cat.key },
    });
    const main = Dom.h('button', {
      type: 'button',
      className: 'project-cache-open',
      onclick: runSafe(() => openSearchCache(p.id, rec.id)),
    });
    if (rec.color) {
      const swatch = Dom.h('span', { className: 'project-cache-swatch', title: rec.color });
      swatch.style.background = rec.color;
      main.append(swatch);
    }
    const thumbSrc = cacheThumbSrc(rec);
    if (thumbSrc) {
      main.append(Dom.h('img', { className: 'project-cache-thumb', src: thumbSrc, alt: '', loading: 'lazy' }));
    }
    main.append(
      Dom.h('span', { className: 'project-cache-kind', text: cat.badge }),
      Dom.h('span', { className: 'project-cache-title', text: (rec.pinned ? '★ ' : '') + rec.label }),
      Dom.h('span', { className: 'project-cache-meta', text: `${rec.count ?? 0} 镜头 · ${formatRelative(rec.updatedAt)}` })
    );
    const actions = Dom.h('div', { className: 'project-cache-actions' },
      Dom.h('button', { type: 'button', title: rec.pinned ? '取消置顶' : '置顶', text: rec.pinned ? '★' : '☆', onclick: runSafe(() => togglePinSearch(p.id, rec.id)) }),
      Dom.h('button', { type: 'button', title: '按原条件重新搜索并更新缓存', text: '重搜', onclick: runSafe(() => refreshSearchCache(p.id, rec.id)) }),
      Dom.h('button', {
        type: 'button',
        title: '重命名记录',
        text: '改名',
        onclick: runSafe(async () => {
          const inp = Dom.h('input', { type: 'text', value: rec.label });
          if (await Dom.confirm({ title: '重命名搜索记录', body: [inp], confirmText: '保存' })) {
            renameSearch(p.id, rec.id, inp.value);
          }
        }),
      }),
      Dom.h('button', { type: 'button', title: '删除此缓存记录', text: '×', onclick: runSafe(() => deleteSearch(p.id, rec.id)) })
    );
    row.append(main, actions);
    return row;
  }

  function renderProjectSearchList(p, searchList) {
    if (!p.searches.length) {
      searchList.replaceChildren(Dom.h('div', { className: 'project-empty' },
        Dom.h('p', { text: '还没有搜索记录。在上方输入画面描述开始搜索，结果会自动缓存在此项目下，随时一键回看。' })));
      return;
    }
    const pinnedAll = p.searches.filter((rec) => rec.pinned);
    const byCategory = new Map();
    for (const rec of p.searches) {
      const cat = cacheCategory(rec);
      if (!byCategory.has(cat.key)) byCategory.set(cat.key, []);
      byCategory.get(cat.key).push(rec);
    }
    const nonEmptyCategories = CACHE_CATEGORIES.filter((c) => byCategory.has(c.key));
    let activeFilter = cacheFilterByProject.get(p.id) || 'all';
    if (activeFilter === 'pinned' && !pinnedAll.length) activeFilter = 'all';
    if (activeFilter !== 'all' && activeFilter !== 'pinned' && !byCategory.has(activeFilter)) activeFilter = 'all';
    cacheFilterByProject.set(p.id, activeFilter);

    const nodes = [];
    if (nonEmptyCategories.length > 1 || pinnedAll.length > 0) {
      const filterBar = Dom.h('div', {
        className: 'project-cache-filters',
        attrs: { role: 'group', 'aria-label': '按类别筛选搜索缓存' },
      });
      const addFilterBtn = (key, label, count) => {
        filterBar.append(Dom.h('button', {
          type: 'button',
          className: 'project-cache-filter-btn',
          dataset: { cacheFilter: key },
          attrs: { 'aria-pressed': String(activeFilter === key) },
          onclick: () => {
            cacheFilterByProject.set(p.id, key);
            renderProjectSearchList(p, searchList);
          },
        },
          Dom.h('span', { text: label }),
          Dom.h('span', { className: 'project-cache-filter-count', text: String(count) })
        ));
      };
      addFilterBtn('all', '全部', p.searches.length);
      if (pinnedAll.length) addFilterBtn('pinned', '已置顶', pinnedAll.length);
      for (const cat of nonEmptyCategories) {
        addFilterBtn(cat.key, cat.label, byCategory.get(cat.key).length);
      }
      nodes.push(filterBar);
    }

    if (activeFilter !== 'all') {
      const list = activeFilter === 'pinned' ? pinnedAll : (byCategory.get(activeFilter) || []);
      nodes.push(Dom.h('div', { className: 'project-cache-flat' }, ...list.map((rec) => renderCacheItem(p, rec))));
      searchList.replaceChildren(...nodes);
      return;
    }

    const groups = [];
    if (pinnedAll.length) groups.push({ key: 'pinned', label: '已置顶', items: pinnedAll });
    const unpinnedByCat = new Map();
    for (const rec of p.searches) {
      if (rec.pinned) continue;
      const cat = cacheCategory(rec);
      if (!unpinnedByCat.has(cat.key)) unpinnedByCat.set(cat.key, []);
      unpinnedByCat.get(cat.key).push(rec);
    }
    for (const cat of CACHE_CATEGORIES) {
      const items = unpinnedByCat.get(cat.key);
      if (items?.length) groups.push({ key: cat.key, label: cat.label, items });
    }

    for (const group of groups) {
      const stateKey = `${p.id}:${group.key}`;
      const details = Dom.h('details', {
        className: 'project-cache-group',
        dataset: { cacheGroup: group.key },
      });
      details.open = !collapsedCacheGroups.has(stateKey);
      details.addEventListener('toggle', () => {
        if (details.open) collapsedCacheGroups.delete(stateKey);
        else collapsedCacheGroups.add(stateKey);
      });
      const latestAt = group.items.reduce((max, item) => Math.max(max, Number(item.updatedAt) || 0), 0);
      const summary = Dom.h('summary', { className: 'project-cache-group-head' },
        Dom.h('span', { className: 'project-cache-group-title', text: group.label }),
        Dom.h('span', { className: 'project-cache-group-count', text: String(group.items.length) }),
        latestAt ? Dom.h('span', { className: 'project-cache-group-meta', text: `最近 ${formatRelative(latestAt)}` }) : null
      );
      const body = Dom.h('div', { className: 'project-cache-group-body' });
      const canFoldTail = groups.length > 1 && group.key !== 'pinned' && group.items.length > CACHE_GROUP_PREVIEW_LIMIT;
      const isExpanded = expandedCacheGroups.has(stateKey);
      const visible = canFoldTail && !isExpanded ? group.items.slice(0, CACHE_GROUP_PREVIEW_LIMIT) : group.items;
      body.append(...visible.map((rec) => renderCacheItem(p, rec)));
      if (canFoldTail) {
        const remaining = group.items.length - visible.length;
        body.append(Dom.h('button', {
          type: 'button',
          className: 'project-cache-group-more',
          text: isExpanded ? '收起' : `展开其余 ${remaining} 条`,
          onclick: () => {
            if (isExpanded) expandedCacheGroups.delete(stateKey);
            else expandedCacheGroups.add(stateKey);
            renderProjectSearchList(p, searchList);
          },
        }));
      }
      details.append(summary, body);
      nodes.push(details);
    }

    searchList.replaceChildren(...nodes);
  }

  async function renderProjectPage() {
    const page = $('project-page');
    if (!page || document.body.dataset.page !== 'project') return;
    const p = project();
    if (!p) { hideProjectPage(); return; }
    const render = ++pageRender;
    const current = () => render === pageRender && project() === p && document.body.dataset.page === 'project';
    const list = (await archive().listAsync()).entries;
    if (!current()) return;
    const byId = new Map(list.map((t) => [t.id, t]));
    const ownTopics = p.topics.map((tid) => byId.get(tid)).filter(Boolean);
    const otherTopics = list.filter((t) => !p.topics.includes(t.id));
    const pool = getReferencePool(p.id);

    $('project-page-title').textContent = p.name;
    $('project-page-summary').textContent = `${ownTopics.length} 个主题 · ${p.searches.length} 条搜索缓存 · ${pool.length} 个参考镜头`;

    // 同步默认偏好控件
    const d = p.defaults || {};
    if ($('project-def-mindur')) $('project-def-mindur').value = Number.isFinite(d.minDur) ? String(d.minDur) : '';
    if ($('project-def-aesthetic')) $('project-def-aesthetic').value = Number.isFinite(d.minAesthetic) ? String(d.minAesthetic) : '';
    if ($('project-def-limit')) $('project-def-limit').value = Number.isInteger(d.videoLimit) ? String(d.videoLimit) : '0';
    if ($('project-def-dedup')) $('project-def-dedup').checked = typeof d.dedupFiles === 'boolean' ? d.dedupFiles : true;
    const countSelect = $('project-inspiration-count');
    if (countSelect) {
      const savedCount = normalizeInspirationCount(d.inspirationCount);
      countSelect.value = INSPIRATION_COUNT_OPTIONS.includes(savedCount) ? String(savedCount) : String(DEFAULT_INSPIRATION_COUNT);
    }

    // 同步 Tab 激活态与数量
    page.querySelectorAll('[data-project-tab]').forEach((btn) => {
      const key = btn.dataset.projectTab;
      const active = key === activeTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      const countEl = btn.querySelector('.tab-count');
      if (countEl) {
        if (key === 'overview') countEl.textContent = String(p.searches.length);
        else if (key === 'topics') countEl.textContent = String(ownTopics.length);
        else if (key === 'pool') countEl.textContent = String(pool.length);
      }
    });
    page.querySelectorAll('[data-project-panel]').forEach((panel) => {
      panel.hidden = panel.dataset.projectPanel !== activeTab;
    });

    // 1. 搜索缓存列表（按类别聚合）
    const searchList = $('project-search-list');
    if (searchList) renderProjectSearchList(p, searchList);

    // 2. 项目主题列表（支持分镜顺序调整 + 从公共库引入）
    const sourceSelect = $('project-source');
    if (sourceSelect) {
      sourceSelect.replaceChildren(...otherTopics.map((t) => new Option(t.name, t.id)));
      if ($('project-copy')) $('project-copy').disabled = !otherTopics.length;
    }
    const topicList = $('project-topics');
    if (topicList) {
      if (!ownTopics.length) {
        topicList.replaceChildren(Dom.h('div', { className: 'project-empty' },
          Dom.h('p', { text: '项目下暂无主题。搜索后点「保存到仓库」，或从上方下拉框复制公共主题到此项目。' })));
      } else {
        topicList.replaceChildren(...ownTopics.map((t, idx) => {
          const item = Dom.h('div', { className: 'project-topic-item', draggable: true });
          item.dataset.topicId = t.id;
          item.addEventListener('dragstart', (e) => {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', t.id);
            item.classList.add('dragging');
          });
          item.addEventListener('dragend', () => item.classList.remove('dragging'));
          item.addEventListener('dragover', (e) => { e.preventDefault(); item.classList.add('drag-over'); });
          item.addEventListener('dragleave', () => item.classList.remove('drag-over'));
          item.addEventListener('drop', (e) => {
            e.preventDefault();
            item.classList.remove('drag-over');
            const draggedId = e.dataTransfer.getData('text/plain');
            if (draggedId && draggedId !== t.id) runSafe(() => reorderTopic(p.id, draggedId, t.id))();
          });
          const openBtn = Dom.h('button', {
            type: 'button',
            className: 'project-topic-open',
            onclick: runSafe(() => Warehouse.load(t)),
          },
            Dom.h('span', { className: 'project-topic-index', text: String(idx + 1).padStart(2, '0') }),
            Dom.h('span', { className: 'project-topic-name', text: t.name }),
            Dom.h('span', { className: 'project-topic-meta', text: `${t.summary?.matches ?? t.matches?.length ?? 0} 片段` })
          );
          const acts = Dom.h('div', { className: 'project-topic-actions' },
            Dom.h('button', { type: 'button', title: '上移段落', text: '↑', disabled: idx === 0, onclick: runSafe(() => reorderTopic(p.id, t.id, ownTopics[idx - 1]?.id)) }),
            Dom.h('button', { type: 'button', title: '下移段落', text: '↓', disabled: idx === ownTopics.length - 1, onclick: runSafe(() => reorderTopic(p.id, t.id, ownTopics[idx + 1]?.id)) }),
            Dom.h('button', { type: 'button', title: '从项目移除（保留在公共仓库）', text: '移出', onclick: runSafe(() => removeTopicFromProject(p.id, t.id)) })
          );
          item.append(openBtn, acts);
          return item;
        }));
      }
    }

    // 3. 灵感线索摘要
    const cueSummary = $('project-inspiration-cues');
    if (cueSummary) {
      const cues = [];
      if (ownTopics.length) cues.push(`${ownTopics.length} 个项目主题`);
      if (p.queries.length) cues.push(`${p.queries.length} 条历史关键词（如「${p.queries.slice(0, 3).join('」「')}」）`);
      if (pool.length) cues.push(`${pool.length} 个参考池镜头`);
      cueSummary.textContent = cues.length ? `当前灵感依据：${cues.join(' + ')}` : '提示：先在项目内搜索一次、添加主题或挑选几个参考镜头，灵感召回会更精准。';
    }

    // 4. 参考池 / 已挑镜头
    const poolGrid = $('project-pool-grid');
    if (poolGrid && activeTab === 'pool') {
      if (!pool.length) {
        poolGrid.replaceChildren(Dom.h('div', { className: 'project-empty' },
          Dom.h('p', { text: '参考池暂无镜头。你在本项目中拖出 ≥3 次、反复预览 ≥5 次、用作相似参考或评分 ≥4 的镜头会自动汇总在这里。' })));
      } else {
        const map = await Bridge.refreshPathMap();
        if (!current()) return;
        const byItemId = new Map([...map.values()].map((it) => [it.id, it]));
        poolGrid.replaceChildren(...pool.map((rec) => {
          const it = rec.example?.itemId ? byItemId.get(rec.example.itemId) : Bridge.itemForPath(rec.example?.video_path);
          const reasons = [];
          if (rec.score != null) reasons.push(`评分 ${rec.score}`);
          if (rec.drag) reasons.push(`拖出 ${rec.drag}次`);
          if (rec.preview) reasons.push(`预览 ${rec.preview}次`);
          if (rec.reference) reasons.push('参考帧');
          const thumbBox = Dom.h('div', { className: 'project-pool-thumb' });
          if (it) {
            const img = Dom.h('img', { alt: it.name || '' });
            const frame = Math.max(0, Number(rec.example?.start_frame) || 0);
            Search.loadThumbnail(img, Api.previewUrl(it.filePath, frame), () => {
              if (it.thumbnailURL) Search.loadThumbnail(img, it.thumbnailURL, () => img.remove());
              else img.remove();
            });
            thumbBox.append(img);
          }
          const card = Dom.h('div', { className: 'project-pool-card' },
            thumbBox,
            Dom.h('div', { className: 'project-pool-info' },
              Dom.h('div', { className: 'project-pool-name', text: it?.name || rec.videoName || '未知素材' }),
              Dom.h('div', { className: 'project-pool-reason', text: reasons.join(' · ') || '已选参考' })
            ),
            Dom.h('button', {
              type: 'button',
              className: 'project-pool-remove',
              title: '从参考池移出',
              text: '×',
              onclick: runSafe(() => removeFromReferencePool(p.id, rec.key)),
            })
          );
          return card;
        }));
      }
    }
  }

  /* ---------- 侧边栏折叠状态 ---------- */
  function isCollapsed(id) { return collapsedProjects.has(id); }
  function toggleCollapsed(id) {
    if (collapsedProjects.has(id)) collapsedProjects.delete(id);
    else collapsedProjects.add(id);
    emitChange();
  }

  /* ---------- 初始化与事件绑定 ---------- */
  function init(controller) {
    scope = controller;
    load();

    // 项目页事件
    const on = (id, fn) => {
      const el = $(id);
      if (el) el.onclick = runSafe(fn);
    };

    on('project-page-rename', () => promptRenameProject(state.selected));
    on('project-page-delete', () => deleteProject(state.selected));
    on('project-page-export', () => exportProjectTimeline(state.selected, 'topics'));
    on('project-page-scope', () => scope?.openScopeDialog());
    on('project-wide', () => enableWideOnce());
    on('project-copy', () => copyTopicToProject($('project-source')?.value, state.selected));
    on('project-draw', () => draw(false));
    on('project-draw-wide', () => draw(true));
    on('project-pool-similar', () => searchByReferencePool(state.selected));
    on('project-pool-export', () => exportProjectTimeline(state.selected, 'pool'));
    on('project-context-name', () => openProjectPage(state.selected));
    on('project-context-exit', () => switchToAll());
    on('project-context-refresh', () => {
      const id = getActiveSearchCacheId();
      if (id) return refreshSearchCache(state.selected, id);
    });

    // 项目页内搜索框直接触发主搜索
    const pageForm = $('project-search-form');
    if (pageForm) {
      pageForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const q = $('project-search-input')?.value.trim();
        if (!q) { Dom.toast('请输入要搜索的画面描述'); return; }
        runSafe(() => {
          const btn = $('btn-search');
          if (btn.disabled || Search.isBusy() || FrameSearch.isBusy() || drawing) throw new Error('搜索服务未就绪或正在处理其他任务');
          Warehouse.showDetached();
          applyProjectDefaults(project());
          $('query').value = q;
          btn.click();
        })();
      });
    }

    // Tab 切换
    $('project-page')?.querySelectorAll('[data-project-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.projectTab;
        renderProjectPage();
      });
    });

    // 默认偏好自动保存
    const bindDef = (id, read) => {
      const el = $(id);
      if (el) el.addEventListener('change', runSafe(() => {
        if (el.reportValidity()) updateProjectDefaults(state.selected, read(el));
      }));
    };
    bindDef('project-def-mindur', (el) => ({ minDur: el.value === '' ? null : Math.max(0, Number(el.value)) }));
    bindDef('project-def-aesthetic', (el) => ({ minAesthetic: el.value === '' ? null : Number(el.value) }));
    bindDef('project-def-limit', (el) => ({ videoLimit: Number(el.value) || 0 }));
    bindDef('project-def-dedup', (el) => ({ dedupFiles: !!el.checked }));
    bindDef('project-inspiration-count', (el) => ({ inspirationCount: normalizeInspirationCount(el.value) }));

    // 监听搜索完成，自动写入当前项目搜索缓存
    document.addEventListener('search-complete', (e) => {
      try { recordSearchCache(e.detail); }
      catch (error) { Dom.toast('保存项目搜索缓存失败：' + error.message, true); }
    });
    document.addEventListener('project-cache-color', (e) => {
      const p = project();
      const id = getActiveSearchCacheId();
      const rec = id && p?.searches.find((item) => item.id === id);
      if (!rec) return;
      const colorFilter = e.detail || null;
      if (!rec.colorFilter && !colorFilter) return;
      try {
        saveSearchRecord(p, { ...rec, color: colorFilter?.color || null, colorFilter });
        emitChange();
      } catch (error) { Dom.toast('保存项目缓存颜色失败：' + error.message, true); }
    });
    document.addEventListener('search-context', () => {
      syncContextBanner();
    });

    if (project()) applyProjectDefaults(project());
    syncContextBanner();
  }

  return {
    init,
    flushSignals,
    identity,
    current: () => project(),
    listProjects,
    projectTopicIds,
    activeSearchCacheId: getActiveSearchCacheId,
    applyDefaults: () => applyProjectDefaults(project()),
    syncSearchControls,
    attach,
    scored,
    signal: (m, k) => signals([m], k),
    signals,
    folderClick,
    folderSuggestions,
    consumeWide,
    switchTo,
    switchToAll,
    openScopeDialog,
    createProject,
    promptCreateProject,
    promptRenameProject,
    deleteProject,
    copyTopicToProject,
    reorderTopic,
    removeTopicFromProject,
    openProjectPage,
    hideProjectPage,
    renderProjectPage,
    openSearchCache,
    refreshSearchCache,
    cacheCategory,
    togglePinSearch,
    renameSearch,
    deleteSearch,
    getReferencePool,
    removeFromReferencePool,
    searchByReferencePool,
    exportProjectTimeline,
    draw,
    isBusy: () => drawing,
    isCollapsed,
    toggleCollapsed,
    syncContextBanner,
    onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  };
})();

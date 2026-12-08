/* 常驻分类导航；只保存浏览偏好，不复制主题结果或搜索范围。 */
const WarehouseNavigation = (() => {
  const $ = (id) => document.getElementById(id);
  let hooks;
  let library;
  let started = false;
  let restoring = false;
  let timer;
  let collapsed = new Set();
  const storageKey = () => `eagle-semantic-navigation:${SearchRecipe.normalize(library)}`;
  const foldersKey = () => `eagle-semantic-library-folders:${SearchRecipe.normalize(library)}`;
  const folderIcon = '▱';
  const SIDEBAR_CACHE_LIMIT = 5;

  function restoreFolders() {
    collapsed = new Set();
    try {
      // 兼容原先随浏览位置保存的折叠记录。
      const ids = JSON.parse(localStorage.getItem(foldersKey()) || 'null')
        ?? JSON.parse(localStorage.getItem(storageKey()) || 'null')?.collapsed;
      if (Array.isArray(ids)) collapsed = new Set(ids.filter((id) => typeof id === 'string'));
    } catch { /* 无有效历史时沿用默认展开。 */ }
  }

  function save() {
    clearTimeout(timer);
    if (!started || restoring || library !== eagle.library.path) return;
    const state = hooks.capture();
    if (!state) return;
    try {
      localStorage.setItem(storageKey(), JSON.stringify({ ...state,
        collapsed: [...collapsed], sidebarScroll: $('library-tree').scrollTop,
        sidebarQuery: $('library-query').value }));
    } catch { /* 存储不可用时继续保留当前会话。 */ }
  }
  function scheduleSave() { clearTimeout(timer); timer = setTimeout(save, 180); }

  function row(label, icon, action, active, count) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'library-nav-row'; button.title = label;
    const symbol = document.createElement('span');
    symbol.textContent = icon; symbol.setAttribute('aria-hidden', 'true');
    if (icon === folderIcon) symbol.innerHTML = '<svg viewBox="0 0 16 16"><path d="M1.5 4h5l1.5 1.5h6.5v8h-13z"/><path d="M1.5 4V2.5h5L8 4h6.5v1.5"/></svg>';
    const text = document.createElement('span');
    text.className = 'library-nav-label'; text.textContent = label;
    button.append(symbol, text);
    if (count != null) {
      const badge = document.createElement('span');
      badge.className = 'library-nav-count'; badge.textContent = count;
      button.append(badge);
    }
    if (active) button.setAttribute('aria-current', 'page');
    button.addEventListener('click', () => {
      if (library !== eagle.library.path) return;
      hooks.attempt(action);
    });
    return button;
  }

  let latestListing = null;
  let request = 0;
  async function refresh(listing = null) {
    if (!hooks || library !== eagle.library.path) return;
    const generation = listing ? request : ++request;
    const source = library;
    try {
      if (!listing) {
        listing = await hooks.snapshot();
      }
      if (generation !== request || source !== eagle.library.path) return;
      latestListing = listing;
      renderListing(listing);
    } catch (error) {
      if (generation === request && source === eagle.library.path) $('library-tree').textContent = `无法读取仓库：${error.message}`;
    }
  }

  function renderProjectsSection(snapshot, state, query) {
    if (typeof EditProjects === 'undefined') return null;
    const section = document.createElement('section');
    section.className = 'library-section library-projects-section';
    const header = document.createElement('div');
    header.className = 'library-section-header';
    const title = document.createElement('span');
    title.className = 'library-section-title';
    title.textContent = '剪辑项目';
    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.id = 'btn-new-project';
    addBtn.className = 'library-section-add';
    addBtn.title = '新建剪辑项目';
    addBtn.setAttribute('aria-label', '新建剪辑项目');
    addBtn.textContent = '＋';
    addBtn.addEventListener('click', () => {
      if (library !== eagle.library.path) return;
      hooks.attempt(() => EditProjects.promptCreateProject());
    });
    header.append(title, addBtn);
    section.append(header);

    const projects = EditProjects.listProjects();
    const currentProject = EditProjects.current();
    const activeCacheId = EditProjects.activeSearchCacheId();
    const page = document.body.dataset.page;
    const entryById = new Map(snapshot.entries.map((e) => [e.id, e]));

    const allMatch = !query || '全部'.includes(query) || '不限文件夹'.includes(query);
    if (allMatch) {
      const isAllActive = !currentProject;
      const allBtn = row('全部', '▦', () => EditProjects.switchToAll(), false);
      allBtn.id = 'project-nav-all';
      allBtn.classList.add('library-project-all');
      if (isAllActive) allBtn.classList.add('active-project');
      allBtn.title = '全部（不限文件夹）';
      allBtn.dataset.navId = 'project:all';
      if (isAllActive) {
        const dot = document.createElement('span');
        dot.className = 'library-project-dot';
        dot.title = '当前使用全部（不限文件夹）';
        allBtn.insertBefore(dot, allBtn.querySelector('.library-nav-label'));
      }
      section.append(allBtn);
    }

    if (!projects.length) {
      if (!query) {
        const hint = document.createElement('button');
        hint.type = 'button';
        hint.className = 'library-project-empty-cta';
        hint.textContent = '＋ 新建项目，沉淀搜索缓存与主题';
        hint.addEventListener('click', () => {
          if (library !== eagle.library.path) return;
          hooks.attempt(() => EditProjects.promptCreateProject());
        });
        section.append(hint);
      }
      return allMatch || !query ? section : null;
    }

    let renderedCount = 0;
    for (const p of projects) {
      const ownEntries = (p.topics || []).map((id) => entryById.get(id)).filter(Boolean);
      const searches = p.searches || [];
      const nameMatch = !query || p.name.toLocaleLowerCase().includes(query);
      const matchedTopics = nameMatch ? ownEntries : ownEntries.filter((e) => e.name.toLocaleLowerCase().includes(query));
      const matchedSearches = nameMatch ? searches : searches.filter((s) =>
        [s.label, s.query].some((value) => value?.toLocaleLowerCase().includes(query)));
      if (query && !nameMatch && !matchedTopics.length && !matchedSearches.length) continue;
      renderedCount += 1;

      const isCurrent = currentProject?.id === p.id;
      const expanded = !!query || !EditProjects.isCollapsed(p.id);
      const group = document.createElement('section');
      group.className = 'library-group library-project-group' + (isCurrent ? ' active-project' : '');
      group.dataset.projectId = p.id;

      const heading = document.createElement('div');
      heading.className = 'library-group-heading';
      const disclosure = document.createElement('button');
      disclosure.type = 'button';
      disclosure.className = 'library-disclosure';
      disclosure.dataset.navId = `project-toggle:${p.id}`;
      disclosure.textContent = expanded ? '▾' : '▸';
      disclosure.setAttribute('aria-label', `${expanded ? '收起' : '展开'}${p.name}`);
      disclosure.setAttribute('aria-expanded', String(expanded));
      disclosure.disabled = !!query;
      disclosure.addEventListener('click', () => {
        if (library !== eagle.library.path) return;
        EditProjects.toggleCollapsed(p.id);
      });

      const totalCount = ownEntries.length + searches.length;
      const projBtn = row(p.name, folderIcon, () => EditProjects.openProjectPage(p.id),
        page === 'project' && isCurrent, totalCount || null);
      projBtn.classList.add('library-project-row');
      projBtn.dataset.navId = `project:${p.id}`;
      if (isCurrent) {
        const dot = document.createElement('span');
        dot.className = 'library-project-dot';
        dot.title = '当前激活项目';
        projBtn.insertBefore(dot, projBtn.querySelector('.library-nav-label'));
      }
      heading.append(disclosure, projBtn);
      group.append(heading);

      if (expanded) {
        const content = document.createElement('div');
        content.className = 'library-children library-project-children';

        if (!query) {
          const quickSearch = row(`在「${p.name}」中搜索`, '＋', async () => {
            if (await EditProjects.switchTo(p.id)) $('query')?.focus();
          }, false);
          quickSearch.classList.add('library-project-subaction');
          quickSearch.dataset.navId = `project-search:${p.id}`;
          content.append(quickSearch);
        }

        if (matchedTopics.length) {
          const sub = document.createElement('div');
          sub.className = 'library-project-sublabel';
          sub.textContent = `已保存主题 (${matchedTopics.length})`;
          content.append(sub);
          for (const entry of matchedTopics) {
            const topic = row(entry.name, entry.favorite ? '★' : '▫', async () => {
              if (EditProjects.current()?.id !== p.id) {
                if (!await EditProjects.switchTo(p.id, { clearSearch: false })) return;
              }
              await hooks.openTopic(entry.id);
            }, page !== 'warehouse' && page !== 'project' && state.topicId === entry.id);
            topic.classList.add('library-topic');
            topic.dataset.navId = `project-topic:${p.id}:${entry.id}`;
            const hit = hooks.newHits?.(entry);
            if (hit) {
              const badge = document.createElement('span');
              badge.className = 'library-nav-new';
              badge.textContent = `+${hit.hits}`;
              topic.append(badge);
            }
            content.append(topic);
          }
        }

        if (matchedSearches.length) {
          const sub = document.createElement('div');
          sub.className = 'library-project-sublabel';
          sub.textContent = `搜索缓存 (${matchedSearches.length})`;
          content.append(sub);
          const visibleSearches = matchedSearches.slice(0, SIDEBAR_CACHE_LIMIT);
          for (const rec of visibleSearches) {
            const isActiveCache = page === 'search' && !state.topicId && isCurrent && activeCacheId === rec.id;
            const icon = rec.pinned ? '★' : '⌕';
            const label = rec.label || rec.query || '未命名搜索';
            const cacheRow = row(label, icon, () => EditProjects.openSearchCache(p.id, rec.id),
              isActiveCache, rec.count ?? null);
            cacheRow.classList.add('library-search-cache-row');
            cacheRow.dataset.navId = `project-cache:${p.id}:${rec.id}`;
            if (rec.pinned) cacheRow.dataset.pinned = 'true';
            const cat = EditProjects.cacheCategory?.(rec);
            if (cat) {
              cacheRow.dataset.cacheCategory = cat.key;
              cacheRow.title = `${cat.label}：${label}`;
            }
            if (rec.color) {
              const swatch = document.createElement('span');
              swatch.className = 'library-cache-dot';
              swatch.style.background = rec.color;
              cacheRow.insertBefore(swatch, cacheRow.querySelector('.library-nav-label'));
            }
            content.append(cacheRow);
          }
          const hiddenCount = matchedSearches.length - visibleSearches.length;
          if (hiddenCount > 0) {
            const moreRow = row(`查看全部缓存（+${hiddenCount}）`, '⋯',
              () => EditProjects.openProjectPage(p.id, 'overview'), false);
            moreRow.classList.add('library-project-subaction', 'library-project-cache-more');
            moreRow.dataset.navId = `project-cache-more:${p.id}`;
            moreRow.title = `在「${p.name}」工作区按类别查看全部 ${matchedSearches.length} 条搜索缓存`;
            content.append(moreRow);
          }
        }

        group.append(content);
      }
      section.append(group);
    }

    if (query && renderedCount === 0 && !allMatch) return null;
    return section;
  }

  function renderListing(snapshot) {
    const tree = $('library-tree');
    const scroll = tree.scrollTop;
    const focusId = tree.contains(document.activeElement) ? document.activeElement.dataset.navId : null;
    const state = hooks.active();
    const page = document.body.dataset.page;
    const query = $('library-query').value.trim().toLocaleLowerCase();
    const fragment = document.createDocumentFragment();

    const projectsSection = renderProjectsSection(snapshot, state, query);
    if (projectsSection) fragment.append(projectsSection);

    const publicHeader = document.createElement('div');
    publicHeader.className = 'library-section-header library-public-header';
    const publicTitle = document.createElement('span');
    publicTitle.className = 'library-section-title';
    publicTitle.textContent = '公共主题库';
    publicHeader.append(publicTitle);
    fragment.append(publicHeader);

    const all = row('全部主题', '▦', () => hooks.openCollection('*', false),
      state.page === 'warehouse' && state.category === '*' && !state.favoritesOnly, snapshot.entries.length);
    all.id = 'btn-archives'; all.dataset.navId = 'all';
    const favorites = row('常用主题', '☆', () => hooks.openCollection('*', true),
      state.page === 'warehouse' && state.favoritesOnly, snapshot.entries.filter((entry) => entry.favorite).length);
    favorites.dataset.navId = 'favorites';
    fragment.append(all, favorites);

    const ownedByProject = typeof EditProjects !== 'undefined' ? EditProjects.projectTopicIds() : new Set();
    const categories = ArchiveStore.categoryTree(snapshot.categories);
    const entriesByCategory = new Map();
    for (const entry of snapshot.entries) {
      const id = categories.byId.has(entry.categoryId) ? entry.categoryId : '';
      // 归属于项目的无分类主题已在上方项目树中展示，不再重复堆在公共「未分类」中
      if (!id && ownedByProject.has(entry.id)) continue;
      if (!entriesByCategory.has(id)) entriesByCategory.set(id, []);
      entriesByCategory.get(id).push(entry);
    }
    const renderGroup = (category) => {
      const expanded = !!query || !collapsed.has(category.id);
      const entries = (entriesByCategory.get(category.id) || []).slice().sort((a, b) =>
        Number(!!b.favorite) - Number(!!a.favorite) || String(b.updatedAt).localeCompare(String(a.updatedAt)));
      const matches = category.path.toLocaleLowerCase().includes(query) ? entries
        : entries.filter((entry) => entry.name.toLocaleLowerCase().includes(query));
      const children = expanded ? category.children.map(renderGroup).filter(Boolean) : [];
      if (query && !matches.length && !children.length && !category.path.toLocaleLowerCase().includes(query)) return null;
      const group = document.createElement('section'); group.className = 'library-group';
      const heading = document.createElement('div'); heading.className = 'library-group-heading';
      const disclosure = document.createElement('button');
      disclosure.type = 'button'; disclosure.className = 'library-disclosure';
      disclosure.dataset.navId = `folder:${category.id}`;
      disclosure.textContent = expanded ? '▾' : '▸';
      disclosure.setAttribute('aria-label', `${expanded ? '收起' : '展开'}${category.name}`);
      disclosure.setAttribute('aria-expanded', String(expanded));
      disclosure.addEventListener('click', () => {
        if (library !== eagle.library.path) return;
        if (expanded) collapsed.add(category.id); else collapsed.delete(category.id);
        // 折叠偏好独立保存，不等待浏览恢复完成或延迟保存计时器。
        try { localStorage.setItem(foldersKey(), JSON.stringify([...collapsed])); }
        catch { /* 存储不可用时继续保留当前会话。 */ }
        renderListing(latestListing); scheduleSave();
      });
      const count = [...category.ids].reduce((total, id) => total + (entriesByCategory.get(id)?.length || 0), 0);
      const folder = row(category.name, folderIcon, () => hooks.openCollection(category.id, false),
        state.page === 'warehouse' && !state.favoritesOnly && state.category === category.id, count);
      folder.title = category.path; folder.dataset.navId = `category:${category.id}`;
      heading.append(disclosure, folder);
      group.append(heading);
      const content = document.createElement('div'); content.className = 'library-children';
      content.append(...children);
      if (expanded) for (const entry of matches) {
        const topic = row(entry.name, entry.favorite ? '★' : '▫', () => hooks.openTopic(entry.id),
          page !== 'warehouse' && page !== 'project' && state.topicId === entry.id);
        topic.classList.add('library-topic'); topic.dataset.navId = `topic:${entry.id}`;
        topic.dataset.favorite = String(!!entry.favorite);
        const hit = hooks.newHits?.(entry);
        if (hit) {
          const badge = document.createElement('span');
          badge.className = 'library-nav-new';
          badge.textContent = `+${hit.hits}`;
          badge.title = `上次更新后加入的素材中可能有 ${hit.hits} 个新命中片段（${hit.videos} 个素材），打开后点「更新结果」预览`;
          topic.append(badge);
        }
        content.append(topic);
      }
      if (expanded) group.append(content);
      return group;
    };
    const roots = [...categories.roots, { id: '', name: '未分类', path: '未分类', children: [], ids: new Set(['']) }];
    fragment.append(...roots.map(renderGroup).filter(Boolean));
    if (query && !fragment.querySelector('.library-group, .library-project-all')) {
      const empty = document.createElement('p'); empty.className = 'library-nav-empty';
      empty.textContent = '没有匹配的项目、记录或主题。'; fragment.append(empty);
    }
    if (!snapshot.entries.length && !(typeof EditProjects !== 'undefined' && EditProjects.listProjects().length)) {
      const empty = document.createElement('p'); empty.className = 'library-nav-empty';
      empty.textContent = '保存搜索结果后，主题会出现在这里。'; fragment.append(empty);
    }
    tree.replaceChildren(fragment); tree.scrollTop = scroll;
    if (focusId) [...tree.querySelectorAll('[data-nav-id]')]
      .find((item) => item.dataset.navId === focusId)?.focus({ preventScroll: true });
    $('topic-search').setAttribute('aria-current',
      page === 'search' && !state.topicId && !(typeof EditProjects !== 'undefined' && EditProjects.activeSearchCacheId()) ? 'page' : 'false');
    scheduleSave();
  }

  function initResize() {
    const resizer = $('library-resizer');
    const sidebar = $('library-sidebar');
    const workspace = document.querySelector('.main-workspace');
    const updateLayout = () => workspace.classList.toggle('narrow-workspace', workspace.clientWidth <= 640);
    const key = 'eagle-semantic-library-width';
    let preferred = 240;
    let drag = null;
    try { const saved = Number(localStorage.getItem(key)); if (saved >= 120 && saved <= 560) preferred = saved; } catch { /* 会话内偏好。 */ }
    const bounds = () => {
      const max = Math.max(120, Math.min(560, document.body.clientWidth - 366));
      return { min: Math.min(180, max), max };
    };
    const apply = () => {
      const { min, max } = bounds();
      const width = Math.round(Math.max(min, Math.min(max, preferred)));
      document.body.style.setProperty('--library-width', `${width}px`);
      // 侧栏很窄时底部入口改为图标、提示单行显示（样式见 .library-compact）
      document.getElementById('library-sidebar')?.classList.toggle('library-compact', width < 200);
      resizer.setAttribute('aria-valuemin', min); resizer.setAttribute('aria-valuemax', max);
      resizer.setAttribute('aria-valuenow', width);
    };
    const persist = () => { try { localStorage.setItem(key, String(preferred)); } catch { /* 会话内偏好。 */ } };
    const finish = (event) => {
      if (!drag || (event.pointerId != null && event.pointerId !== drag.id)) return;
      const id = drag.id; drag = null;
      document.body.classList.remove('resizing-library');
      if (resizer.hasPointerCapture(id)) resizer.releasePointerCapture(id);
      persist();
    };
    resizer.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      drag = { id: event.pointerId, x: event.clientX, width: sidebar.getBoundingClientRect().width };
      resizer.setPointerCapture(event.pointerId); document.body.classList.add('resizing-library');
    });
    resizer.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.id) return;
      const { min, max } = bounds();
      preferred = Math.max(min, Math.min(max, drag.width + event.clientX - drag.x)); apply();
    });
    ['pointerup', 'pointercancel', 'lostpointercapture'].forEach((name) => resizer.addEventListener(name, finish));
    window.addEventListener('blur', finish);
    resizer.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      const { min, max } = bounds();
      preferred = event.key === 'Home' ? min : event.key === 'End' ? max
        : Math.max(min, Math.min(max, sidebar.getBoundingClientRect().width + (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 40 : 10)));
      apply(); persist();
    });
    new ResizeObserver(apply).observe(document.body); apply();
    new ResizeObserver(updateLayout).observe(workspace); updateLayout();
  }

  function init(callbacks) {
    hooks = callbacks; library = eagle.library.path;
    restoreFolders();
    initResize();
    // 「新搜索」「管理分类」「备份 / 回收站」常驻侧栏，点击事件由 Warehouse 统一绑定。
    $('library-query').addEventListener('input', () => { if (latestListing) renderListing(latestListing); });
    ['library-tree', 'warehouse-grid', 'results'].forEach((id) => $(id).addEventListener('scroll', scheduleSave, { passive: true }));
    document.addEventListener('search-context', scheduleSave);
    window.addEventListener('pagehide', save);
    window.addEventListener('beforeunload', save);
    window.addEventListener('blur', save);
    window.addEventListener('focus', () => { if (!document.hidden) void refresh(); });
    document.addEventListener('visibilitychange', () => { if (document.hidden) save(); });
    refresh();
  }

  async function show() {
    if (library !== eagle.library.path) {
      library = eagle.library.path; started = false; latestListing = null;
      restoreFolders();
      $('library-query').value = '';
    }
    if (restoring) return;
    if (started) {
      restoring = true;
      try { await hooks.resume(); }
      catch (error) { hooks.toast(`恢复浏览位置失败：${error.message}`, true); }
      finally { restoring = false; refresh(); }
      return;
    }
    started = true; restoring = true;
    const source = library;
    let saved;
    try { saved = JSON.parse(localStorage.getItem(storageKey()) || 'null'); } catch { /* 无有效历史时打开全部主题。 */ }
    if (typeof saved?.sidebarQuery === 'string') $('library-query').value = saved.sidebarQuery;
    await refresh();
    if (source !== library || source !== eagle.library.path) { restoring = false; started = false; return; }
    $('library-tree').scrollTop = Math.max(0, Number(saved?.sidebarScroll) || 0);
    try { await hooks.restore(saved); }
    catch (error) { hooks.toast(`恢复浏览位置失败：${error.message}`, true); }
    finally {
      restoring = false; refresh();
    }
  }
  return { init, show, refresh, save };
})();

const assert = require('assert');
const os = require('os');
const path = require('path');
const { revealControl, closeCompactMenus, selectPreviewLayout } = require('./helpers');

async function runCompactLayoutSmoke(page) {
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  assert.strictEqual(await page.locator('.topbar').count(), 0, '删除标题和常驻服务状态栏');
  assert.strictEqual(await page.locator('#service-text').textContent(), '加载搜索服务…');
  assert(await page.locator('#service-text').isVisible());
  assert(await page.locator('#btn-index-primary').isDisabled());
  await page.evaluate(() => __serviceCallback('offline', '模拟搜索服务连接失败'));
  assert((await page.locator('#service-dot').getAttribute('class')).includes('offline'));
  assert((await page.locator('#service-status').getAttribute('title')).includes('连接失败'));
  await page.evaluate(() => __serviceCallback('online', '搜索服务已连接'));
  assert((await page.locator('#service-dot').getAttribute('class')).includes('online'));
  assert(!(await page.locator('#service-text').isVisible()), '连接后仅保留绿灯');
  assert.strictEqual(await page.locator('#library-sidebar #service-status + #index-mode-picker').count(), 1, '服务状态与索引位于左侧仓库栏');
  assert.strictEqual(await page.locator('#library-sidebar .library-sidebar-footer #warehouse-categories + #warehouse-recovery + #btn-settings').count(), 1);
  assert.strictEqual(await page.locator('.search-row > #btn-search ~ #result-filter-menu').count(), 1, '筛选与搜索框位于同一顶栏');
  assert(!(await page.locator('#btn-organize-undo').isVisible()), '普通搜索不显示撤销整理');
  assert.strictEqual(await page.locator('#btn-prepare-clip, #btn-drag-clip, #btn-clip-directory, #btn-frame-text, #result-orientation, #topic-review, #frame-text-dialog').count(), 0);
  await page.locator('#result-filter-menu summary').click();
  await revealControl(page, '#search-time');
  assert(await page.locator('#search-time').isVisible());
  await revealControl(page, '#search-time');
  await page.locator('#search-time').selectOption('custom');
  await revealControl(page, '#search-time-start');
  assert(await page.locator('#search-time-start').isVisible());
  await revealControl(page, '#search-time');
  await page.locator('#search-time').selectOption('all');
  await page.keyboard.press('Escape');
  assert.strictEqual(await page.locator('.compact-menu[open]').count(), 0);
  await page.locator('#query').fill('侧栏布局验证');
  await page.locator('#btn-search').click();
  await page.waitForFunction(() => Search.getRawMatches().length > 0);
  const actionHeights = await page.locator('#view-bar > button, #view-bar > .compact-menu > summary').evaluateAll((nodes) => nodes
    .filter((node) => node.getBoundingClientRect().height > 0).map((node) => node.getBoundingClientRect().height));
  assert(actionHeights.every((height) => height === 28), '下拉菜单与普通操作按钮等高');
  assert(!(await page.locator('#inspector').isVisible()), '未选择片段时收起素材详情，把宽度留给结果');
  const fixture = await page.evaluate(() => {
    Object.assign(window.__items[0], { width: 1920, height: 1080, size: 10485760, star: 3,
      lastModified: Date.UTC(2026, 9, 1), tags: ['原标签', ...Array.from({ length: 13 }, (_, i) => `标签 ${i}`)] });
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.add({ name: '右侧主题 <测试>', matches: Search.getRawMatches().slice(0, 1),
      recipe: (Search.getRecipe() || SearchRecipe.capture('text', '验证条件', null, null, 11)), view: Search.getView() });
    TopicRelations.refresh();
    return { name: entry.name, files: JSON.stringify([...window.__files]), requests: window.__requests.length };
  });
  await closeCompactMenus(page);
  await page.locator('#results .card .name').first().dblclick();
  assert(await page.locator('#preview-panel').isVisible());
  assert(!(await page.locator('#inspector-empty').isVisible()));
  assert.strictEqual(await page.locator('#preview-tags button').count(), 14);
  assert((await page.locator('#preview-rating').textContent()).includes('★★★☆☆'));
  assert((await page.locator('#preview-details').textContent()).includes('1920 × 1080'));
  assert((await page.locator('#preview-details').textContent()).includes('10.00 MB'));
  await page.waitForFunction((name) => document.getElementById('preview-membership').textContent.includes(name), fixture.name);
  assert.strictEqual(await page.locator('#preview-membership button img').count(), 0);
  for (const width of [1450, 1100, 800, 480]) {
    await page.setViewportSize({ width, height: 740 });
    const geometry = await page.evaluate(() => {
      const list = document.getElementById('results').getBoundingClientRect();
      const inspector = document.querySelector('.inspector').getBoundingClientRect();
      return { listRight: list.right, inspectorLeft: inspector.left, inspectorRight: inspector.right,
        top: list.top, height: list.height, width: document.body.scrollWidth,
        sideOverflow: document.querySelector('.inspector').scrollWidth - document.querySelector('.inspector').clientWidth };
    });
    assert(geometry.inspectorLeft >= geometry.listRight - 1, '详情栏位于结果右侧');
    assert(geometry.inspectorRight <= width + 1 && geometry.width <= width, `${width}px 页面不横向溢出`);
    assert(geometry.sideOverflow <= 1 && geometry.height > 350, '侧栏不横向溢出且结果保留高度');
    assert(geometry.top < (width <= 600 ? 280 : 235), '收纳选项后结果首屏保持紧凑');
    await page.screenshot({ path: path.join(os.tmpdir(), `eagle-inspector-light-${width}.png`) });
  }
  await page.setViewportSize({ width: 1100, height: 740 });
  const resizer = page.locator('#inspector-resizer');
  const originalWidth = await page.locator('#inspector').evaluate((element) => element.getBoundingClientRect().width);
  const edge = await resizer.boundingBox();
  await page.mouse.move(edge.x + edge.width / 2, edge.y + 100);
  await page.mouse.down();
  await page.mouse.move(edge.x + edge.width / 2 - 100, edge.y + 100, { steps: 5 });
  await page.mouse.up();
  const wider = await page.locator('#inspector').evaluate((element) => element.getBoundingClientRect().width);
  assert(Math.abs(wider - originalWidth - 100) <= 1, '接缝向左拖动增大右栏');
  assert.strictEqual(Number(await page.evaluate(() => localStorage.getItem('eagle-semantic-inspector-width'))), wider);
  assert(!(await page.locator('body').getAttribute('class') || '').includes('resizing-inspector'), '结束拖动恢复页面交互');
  await page.setViewportSize({ width: 480, height: 740 });
  await page.waitForFunction(() => document.getElementById('inspector').offsetWidth <= 274);
  assert.strictEqual(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
  await page.setViewportSize({ width: 1100, height: 740 });
  await page.waitForFunction((width) => Math.abs(document.getElementById('inspector').offsetWidth - width) <= 1, wider);
  await resizer.focus();
  await page.keyboard.press('ArrowRight');
  assert.strictEqual(Number(await resizer.getAttribute('aria-valuenow')), wider - 10);
  assert.strictEqual(await page.locator('#results .preview-active').count(), 1, '调宽快捷键不切换预览');
  await page.keyboard.press('End');
  assert.strictEqual(await resizer.getAttribute('aria-valuenow'), await resizer.getAttribute('aria-valuemax'));
  await page.keyboard.press('Home');
  assert.strictEqual(await resizer.getAttribute('aria-valuenow'), await resizer.getAttribute('aria-valuemin'));
  await page.keyboard.press('ArrowLeft');
  const layoutSnapshot = await page.evaluate(() => ({
    active: ArchiveStore.sceneKey(Search.getActiveMatch()), matches: Search.getRawMatches().length,
    requests: window.__requests.length, files: JSON.stringify([...window.__files]),
  }));
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await selectPreviewLayout(page, 'top');
  assert.strictEqual(await page.evaluate(() => localStorage.getItem('eagle-semantic-preview-layout')), 'top');
  assert(!(await resizer.isVisible()));
  assert(!(await page.locator('#preview-membership').isVisible()));
  assert(await page.locator('#preview-panel').isVisible());
  for (const width of [1100, 800, 480]) {
    await page.setViewportSize({ width, height: 740 });
    const boxes = await page.evaluate(() => {
      const preview = document.getElementById('preview-panel').getBoundingClientRect();
      const results = document.getElementById('results').getBoundingClientRect();
      return { previewBottom: preview.bottom, resultsTop: results.top, resultsWidth: results.width,
        workspaceWidth: document.querySelector('.result-workspace').getBoundingClientRect().width,
        pageWidth: document.body.scrollWidth, viewport: innerWidth };
    });
    assert(boxes.previewBottom <= boxes.resultsTop + 1, '顶部预览位于列表上方');
    assert(Math.abs(boxes.resultsWidth - boxes.workspaceWidth) <= 1 && boxes.pageWidth <= width, '顶部模式释放右栏空间');
    await page.screenshot({ path: path.join(os.tmpdir(), `eagle-preview-top-${width}.png`) });
  }
  await selectPreviewLayout(page, 'sidebar');
  await page.setViewportSize({ width: 1100, height: 740 });
  assert(await resizer.isVisible());
  assert.strictEqual(Number(await resizer.getAttribute('aria-valuenow')), 230, '恢复右栏原有宽度偏好');
  assert.deepStrictEqual(await page.evaluate(() => ({
    active: ArchiveStore.sceneKey(Search.getActiveMatch()), matches: Search.getRawMatches().length,
    requests: window.__requests.length, files: JSON.stringify([...window.__files]),
  })), layoutSnapshot, '切换布局保留当前片段与结果，不搜索或写仓库');
  assert.strictEqual(await page.locator('#results .pick:checked').count(), 1);
  await selectPreviewLayout(page, 'top');
  await page.setViewportSize({ width: 1100, height: 900 });
  const vertical = page.locator('#preview-resizer');
  assert(await vertical.isVisible());
  await page.waitForFunction(() => document.getElementById('preview-resizer').getAttribute('aria-valuemax') > 400);
  const initialHeight = await page.locator('#preview-panel').evaluate((node) => node.getBoundingClientRect().height);
  const firstVideoHeight = await page.locator('#preview-video').evaluate((node) => node.getBoundingClientRect().height);
  const divider = await vertical.boundingBox();
  await page.mouse.move(divider.x + divider.width / 2, divider.y + divider.height / 2);
  await page.mouse.down();
  await page.mouse.move(divider.x + divider.width / 2, divider.y + divider.height / 2 + 80, { steps: 5 });
  await page.mouse.up();
  assert(Math.abs(await page.locator('#preview-panel').evaluate((node) => node.getBoundingClientRect().height) - initialHeight - 80) <= 1,
    '横向接缝往下拖增大顶部预览');
  assert(await page.locator('#preview-video').evaluate((node) => node.getBoundingClientRect().height) > firstVideoHeight,
    '调整高度同时放大画面');
  assert.strictEqual(Number(await page.evaluate(() => localStorage.getItem('eagle-semantic-preview-height'))), Math.round(initialHeight + 80));
  await vertical.focus();
  await page.keyboard.press('ArrowUp');
  assert.strictEqual(Number(await vertical.getAttribute('aria-valuenow')), Math.round(initialHeight + 70));
  await page.keyboard.press('Home');
  assert.strictEqual(await vertical.getAttribute('aria-valuenow'), await vertical.getAttribute('aria-valuemin'));
  await page.keyboard.press('End');
  assert.strictEqual(await vertical.getAttribute('aria-valuenow'), await vertical.getAttribute('aria-valuemax'));
  const preferredHeight = await page.evaluate(() => localStorage.getItem('eagle-semantic-preview-height'));
  await page.setViewportSize({ width: 1100, height: 600 });
  await page.waitForFunction(() => document.getElementById('results').getBoundingClientRect().height >= 199);
  assert.strictEqual(await page.evaluate(() => localStorage.getItem('eagle-semantic-preview-height')), preferredHeight,
    '缩小窗口限高但不覆盖偏好');
  await page.locator('#btn-close-preview').click();
  assert(!(await vertical.isVisible()), '收起预览后隐藏高度接缝');
  await page.locator('#results .card .name').first().dblclick();
  assert(await vertical.isVisible());
  await selectPreviewLayout(page, 'sidebar');
  await page.setViewportSize({ width: 1100, height: 740 });
  await revealControl(page, '#btn-clear-selection');
  await page.locator('#btn-clear-selection').click();
  await page.locator('#result-filter-menu summary').click();
  await page.keyboard.press('Escape');
  assert(await page.locator('#preview-panel').isVisible(), 'Esc 优先关闭菜单，保留预览');
  await page.locator('#preview-membership button').click();
  await page.waitForFunction((name) => document.getElementById('topic-name').textContent === name, fixture.name);
  assert(await page.locator('#btn-organize-undo').isVisible(), '具体主题内显示撤销整理');
  assert.strictEqual(await page.locator('#view-bar #btn-save-results ~ #btn-organize-undo').count(), 1);
  await selectPreviewLayout(page, 'top');
  await page.locator('#btn-archives').click();
  await page.waitForFunction(() => document.body.dataset.page === 'warehouse');
  assert.strictEqual(await page.locator('.result-workspace').evaluate((node) => getComputedStyle(node).display), 'none',
    '顶部模式进入仓库时，主题结果工作区必须整体隐藏');
  const warehouseBounds = await page.locator('#warehouse-page').boundingBox();
  assert(Math.abs(warehouseBounds.y + warehouseBounds.height - 740) <= 1, '仓库占满工具栏下方剩余高度');
  assert(!(await page.locator('#warehouse-topic').isVisible()));
  assert(!(await page.locator('#view-bar').isVisible()));
  assert(!(await page.locator('#results').isVisible()));
  assert(!(await page.locator('#btn-organize-undo').isVisible()), '仓库列表不显示撤销整理');
  assert(await page.locator('#btn-settings').isVisible());
  await page.locator('#topic-search').click();
  assert.strictEqual(await page.locator('.result-workspace').evaluate((node) => getComputedStyle(node).display), 'grid',
    '返回后恢复顶部预览布局');
  await selectPreviewLayout(page, 'sidebar');
  assert(!(await page.locator('#btn-organize-undo').isVisible()), '回到普通搜索隐藏撤销整理');
  assert.strictEqual(await page.evaluate(() => JSON.stringify([...window.__files])), fixture.files, '查看详情和主题跳转不写盘');
  assert.strictEqual(await page.evaluate(() => window.__requests.length), fixture.requests, '查看详情不重新推理');
  await closeCompactMenus(page);
  await page.locator('#results .card .name').first().dblclick();
  await page.locator('#btn-close-preview').click();
  assert(!(await page.locator('#inspector').isVisible()), '收起预览后素材详情一并收起');
  await closeCompactMenus(page);
  await page.locator('#results .card .name').first().dblclick();
  await page.keyboard.press('ArrowRight');
  assert.strictEqual(await page.locator('#results .preview-active').count(), 1);
  await page.keyboard.press('Escape');
  assert(!(await page.locator('#preview-panel').isVisible()));
  const savedSearch = await page.evaluate(() => Search.captureState());
  await selectPreviewLayout(page, 'top');
  await page.evaluate(() => Search.restoreState(null));
  assert(await page.locator('#empty-state').isVisible());
  await page.locator('#btn-archives').click();
  await page.waitForFunction(() => document.body.dataset.page === 'warehouse');
  assert(!(await page.locator('#empty-state').isVisible()), '空搜索提示不得叠在仓库下半屏');
  assert.strictEqual(await page.locator('.result-workspace').evaluate((node) => getComputedStyle(node).display), 'none');
  await page.locator('#topic-search').click();
  await page.evaluate((state) => Search.restoreState(state), savedSearch);
  await selectPreviewLayout(page, 'sidebar');
}

async function runPreviewPlaybackSmoke(page, base64) {
  await page.evaluate(async (data) => {
    const bytes = Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    const item = window.__items[0];
    item.fileURL = URL.createObjectURL(new Blob([bytes], { type: 'video/mp4' }));
    await Bridge.refreshPathMap();
    const matches = [125, 180].map((frame) => ({ video_path: item.filePath, video_name: item.name,
      start_frame: frame, end_frame: frame + 100, fps: 25, similarity: 20,
      start: String(frame / 25), end: String(frame / 25 + 4), duration_seconds: 4 }));
    await Search.loadResults(matches, '预览回归', null, { minDur: 0, sortBy: 'sim', grouped: false });
    Object.assign(document.getElementById('preview-video'), { muted: true, volume: 0.4, playbackRate: 1.25 });
    window.__mediaEvents = [];
    for (const name of ['loadstart', 'loadedmetadata', 'playing', 'waiting', 'seeked']) {
      document.addEventListener(name, (event) => {
        if (event.target.tagName === 'VIDEO') __mediaEvents.push({ name, time: performance.now(), id: event.target.id,
          hover: event.target.classList.contains('hover-video') });
      }, true);
    }
    document.querySelector('#results .thumb-box').addEventListener('mouseenter', () => { window.__hoverStarted = performance.now(); });
  }, base64);
  await selectPreviewLayout(page, 'top');
  await page.locator('#btn-archives').hover();
  await page.locator('#results .thumb-box').first().hover();
  await page.waitForFunction(() => document.querySelector('.hover-video.ready'));
  const firstPaintMs = await page.evaluate(() => performance.now() - __hoverStarted);
  await page.waitForFunction(() => document.querySelector('.hover-video')?.currentTime > 5.8);
  const before = await page.evaluate(() => {
    window.__warmHoverPlayer = document.querySelector('.hover-video');
    window.__handoffTime = __warmHoverPlayer.currentTime;
    window.__handoffSeeks = 0;
    __warmHoverPlayer.addEventListener('seeking', () => { window.__handoffSeeks += 1; });
    return { loads: __mediaEvents.filter((event) => event.name === 'loadstart').length };
  });
  await page.locator('#results .thumb-box').first().dblclick();
  await page.waitForFunction(() => document.getElementById('preview-panel').dataset.state === 'ready');
  const after = await page.evaluate(() => ({
    samePlayer: document.getElementById('preview-video') === __warmHoverPlayer,
    loads: __mediaEvents.filter((event) => event.name === 'loadstart').length,
    volume: document.getElementById('preview-video').volume,
    muted: document.getElementById('preview-video').muted,
    rate: document.getElementById('preview-video').playbackRate,
    time: document.getElementById('preview-video').currentTime,
    handoffTime: __handoffTime,
    seeks: __handoffSeeks,
    poster: document.getElementById('preview-video').getAttribute('poster'),
  }));
  console.log('preview timing evidence', { firstPaintMs, ...before, ...after });
  assert(after.samePlayer, '点击悬停中的素材复用已解码播放器');
  assert.strictEqual(after.loads, before.loads, '悬停转点击不重新加载同一文件');
  assert.strictEqual(after.poster, null, '接管已有解码画面时不再请求封面');
  assert.strictEqual(after.seeks, 1, '已播放的悬停视频展开后定位回片段开头');
  assert(after.time >= 5.08 && after.time < after.handoffTime, '大预览从片段开头播放，保留原有两帧起播偏移');
  assert(after.muted && after.volume === 0.4 && after.rate === 1.25, '复用播放器保留音量、静音与播放速度');
  await page.locator('#btn-archives').hover();
  await page.locator('#results .thumb-box').first().hover();
  assert.strictEqual(await page.locator('.hover-video').count(), 0, '当前预览卡片不重复创建悬停解码器');
  await page.waitForFunction(() => document.getElementById('preview-video').currentTime > 5.7);
  const loaded = after.loads;
  await page.locator('#results .card .name').nth(1).dblclick();
  await page.waitForFunction(() => document.getElementById('preview-panel').dataset.state === 'ready'
    && document.getElementById('preview-video').currentTime >= 7.2);
  assert.strictEqual(await page.evaluate(() => __mediaEvents.filter((event) => event.name === 'loadstart').length), loaded,
    '同一视频切换片段只定位，不重载源文件');
  await page.evaluate(() => {
    const video = document.getElementById('preview-video');
    video.dispatchEvent(new Event('waiting'));
    if (document.getElementById('preview-panel').dataset.state !== 'ready') throw new Error('短暂等待不应立即闪烁缓冲提示');
    video.pause();
  });
  await page.waitForFunction(() => document.getElementById('preview-status').hidden);
  assert.strictEqual(await page.locator('#preview-panel').getAttribute('data-state'), 'ready', '暂停后清除缓冲提示');
  const videoTime = await page.evaluate(() => document.getElementById('preview-video').currentTime);
  await page.keyboard.press('.');
  await page.waitForFunction(() => !document.getElementById('preview-video').seeking);
  assert(await page.evaluate((time) => document.getElementById('preview-video').paused
    && document.getElementById('preview-video').currentTime > time, videoTime), '逐帧保持暂停，不被加载事件恢复播放');
  await page.keyboard.press('Space');
  await page.waitForFunction(() => !document.getElementById('preview-video').paused);
  await page.keyboard.press('Space');
  await page.waitForFunction(() => document.getElementById('preview-video').paused);
  // 保留真实解码/播放，空 buffered 也不能额外延迟播放请求。
  await page.evaluate(() => {
    const video = document.getElementById('preview-video');
    Object.defineProperty(video, 'buffered', { configurable: true, get: () => ({ length: 0 }) });
  });
  await page.locator('#results .card .name').first().dblclick();
  await page.waitForFunction(() => {
    const video = document.getElementById('preview-video');
    return document.getElementById('preview-panel').dataset.state === 'ready'
      && !video.paused && video.currentTime > 5.2;
  }, null, { timeout: 5000 });
  await page.evaluate(() => { delete document.getElementById('preview-video').buffered; });
  // 同一事件轮中进入并点击，元数据尚未到达时也应接管在途加载。
  const quick = await page.evaluate(() => {
    Search.pausePreview();
    const thumb = document.querySelector('#results .thumb-box');
    thumb.dispatchEvent(new MouseEvent('mouseenter'));
    const loading = document.querySelector('.hover-video');
    const ready = loading.readyState;
    thumb.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    return { ready, reused: loading === document.getElementById('preview-video') };
  });
  assert.strictEqual(quick.ready, 0, '快速点击覆盖元数据尚未到达的分支');
  assert(quick.reused, '快速点击也复用正在加载的悬停播放器');
  await page.waitForFunction(() => {
    const video = document.getElementById('preview-video');
    return !video.paused && !video.seeking && video.currentTime > 5.2;
  });
  await page.evaluate(() => Search.pausePreview());
  await page.locator('#results .card .name').first().dblclick();
  await page.waitForFunction(() => {
    const video = document.getElementById('preview-video');
    return !video.paused && !video.seeking && video.currentTime > 5.2;
  });
  const sourceBeforePosterError = await page.evaluate(() => {
    const video = document.getElementById('preview-video');
    if (video.error) throw new Error('必须在源视频正常播放时模拟封面错误');
    const before = { src: video.src, time: video.currentTime };
    // Eagle Chromium 108 的 poster 失败会向 video 派发 error，MediaError 仍为空。
    video.dispatchEvent(new Event('error'));
    return before;
  });
  await page.waitForFunction((before) => {
    const video = document.getElementById('preview-video');
    return video.src === before.src && !video.paused && video.currentTime > before.time + 0.1
      && document.getElementById('preview-panel').dataset.state === 'ready';
  }, sourceBeforePosterError, { timeout: 5000 });
  const mediaFailure = await page.evaluate(() => {
    const video = document.getElementById('preview-video');
    const src = video.src;
    Object.defineProperty(video, 'error', { configurable: true, value: { code: 4, message: '模拟解码失败' } });
    video.dispatchEvent(new Event('error'));
    const result = { src, after: video.src, state: document.getElementById('preview-panel').dataset.state, paused: video.paused };
    delete video.error;
    return result;
  });
  assert.strictEqual(mediaFailure.after, mediaFailure.src, '媒体失败不改变原视频地址，不触发切片');
  assert(mediaFailure.paused && mediaFailure.state === 'error', '失败后停止播放器并显示可重试错误');
}

async function runMediaDragSmoke(page) {
  await page.locator('#query').fill('拖拽验证');
  await page.locator('#btn-search').click();
  await page.waitForFunction(() => Search.getRawMatches().length > 0);
  const thumbs = page.locator('#results .thumb-box');
  assert(await thumbs.first().getAttribute('draggable') === 'true');
  await thumbs.first().dispatchEvent('dragstart');
  assert.strictEqual(await page.evaluate(() => __drags[0].length), 1);
  await closeCompactMenus(page);
  await page.locator('#results .pick').nth(0).check();
  await closeCompactMenus(page);
  await page.locator('#results .pick').nth(1).check();
  await page.evaluate(() => { window.__mediaStatCalls = 0; });
  await thumbs.first().dispatchEvent('dragstart');
  assert.strictEqual(await page.evaluate(() => __drags[1].length), 1, '同素材多个片段只拖一份');
  assert.strictEqual(await page.evaluate(() => __mediaStatCalls), 1, '同原视频多个片段只检查一次文件');
  assert.strictEqual(await page.evaluate(() => window.__clipRequests?.length || 0), 0, '原视频拖拽不调用生成接口');
  // 点击文字打开预览，避开刚拖拽后的缩略图点击抑制。
  await closeCompactMenus(page);
  await page.locator('#results .card .name').first().dblclick();
  assert.strictEqual(await page.locator('#btn-drag-clip, #btn-prepare-clip, #btn-clip-directory').count(), 0);
  const count = await page.evaluate(() => __drags.length);
  await page.evaluate(() => { eagle.library.path = 'D:/other.library'; });
  await thumbs.first().dispatchEvent('dragstart');
  assert.strictEqual(await page.evaluate(() => __drags.length), count, '跨库拒绝原视频拖出');
  await page.evaluate(() => { eagle.library.path = 'D:/fixture.library'; });
  const beforeMissing = await page.evaluate(() => __drags.length);
  await page.evaluate(() => { window.__missingDragFile = __items[0].filePath; });
  // 素材映射失效后不得继续拖出旧路径。
  await page.evaluate(() => { Bridge.invalidateCache(); });
  await thumbs.first().dispatchEvent('dragstart');
  assert.strictEqual(await page.evaluate(() => __drags.length), beforeMissing);
  await page.evaluate(() => Bridge.refreshPathMap());
}

async function runResultRelationsSmoke(page) {
  const fixture = await page.evaluate(async () => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const source = Search.captureState();
    const items = window.__items;
    items[0].width = 1920; items[0].height = 1080;
    items[1].width = 1080; items[1].height = 1920;
    items[2].width = 600; items[2].height = 600;
    const matches = items.map((item, i) => ({ eagleItemId: item.id, video_path: item.filePath, video_name: item.name,
      start_frame: 70000 + i * 100, end_frame: 70100 + i * 100, fps: 25, similarity: 30 - i,
      start: '00:01', end: '00:05', duration_seconds: 4 + i }));
    const view = { sortBy: 'sim', grouped: false, minDur: 0 };
    const a = archive.add({ name: '组合比较 A', matches: matches.slice(0, 2), view, recipe: (Search.getRecipe() || SearchRecipe.capture('text', '验证条件', null, null, 11)) });
    const b = archive.add({ name: '组合比较 B', matches: [matches[0], matches[2]], view, recipe: (Search.getRecipe() || SearchRecipe.capture('text', '验证条件', null, null, 11)) });
    await Search.loadResults(matches, '组合比较来源', (Search.getRecipe() || SearchRecipe.capture('text', '验证条件', null, null, 11)), view);
    return { source, a: a.id, b: b.id, matches, files: JSON.stringify([...window.__files]), requests: window.__requests.length };
  });
  await revealControl(page, '#topic-scene-query');
  await page.locator('#topic-scene-query').fill('城市');
  await revealControl(page, '#result-tags');
  await page.locator('#result-tags').fill('原标签');
  await revealControl(page, '#result-max-dur');
  await page.locator('#result-max-dur').fill('4');
  await revealControl(page, '#result-max-dur');
  await page.locator('#result-max-dur').blur();
  await page.waitForFunction(() => Search.getAllMatches().length === 1);
  assert.strictEqual(await page.locator('#result-count').textContent(), '1/3 条');
  assert.strictEqual(await page.locator('#topic-scene-filter').evaluate((el) => el.scrollWidth <= el.clientWidth), true);
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await revealControl(page, '#topic-scene-query');
  await page.locator('#topic-scene-query').fill('不存在的名称');
  // 失焦保存浏览位置发生在防抖应用之前，仍须保留待应用的输入。
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await page.waitForFunction(() => Search.getAllMatches().length === 0);
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()), null, '隐藏片段不会残留勾选');
  await revealControl(page, '#result-filter-clear');
  await page.locator('#result-filter-clear').click();
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 3);
  await revealControl(page, '#result-max-dur');
  await page.locator('#result-max-dur').fill('2'); await page.locator('#result-max-dur').blur();
  await revealControl(page, '#view-min-dur');
  await page.locator('#view-min-dur').fill('3'); await page.locator('#view-min-dur').blur();
  assert.strictEqual(await page.locator('#view-min-dur').inputValue(), '0', '上下限冲突不应用无效条件');
  await revealControl(page, '#result-filter-clear');
  await page.locator('#result-filter-clear').click();
  await closeCompactMenus(page);
  await page.locator('#results .card .name').first().dblclick();
  await page.waitForFunction(() => document.getElementById('preview-membership').textContent.includes('组合比较 A'));
  for (const width of [1100, 480]) {
    await page.setViewportSize({ width, height: 720 });
    assert(await page.locator('#topic-scene-filter').evaluate((el) => el.scrollWidth <= el.clientWidth));
    await page.screenshot({ path: path.join(os.tmpdir(), `eagle-result-filters-${width}.png`) });
  }
  await page.setViewportSize({ width: 1100, height: 720 });
  assert.strictEqual(await page.locator('#preview-membership button').count(), 2);
  await page.locator('#preview-membership').getByRole('button', { name: '组合比较 A', exact: true }).click();
  await page.waitForFunction(() => document.getElementById('topic-name').textContent === '组合比较 A');
  assert.strictEqual(await page.evaluate(() => Search.getRawMatches().length), 2, '归属面板可打开对应主题');
  await page.locator('#topic-search').click();
  assert.strictEqual(await page.evaluate(() => Search.getRawMatches().length), 3, '从归属主题返回保留来源会话');
  await page.evaluate(({ a, b }) => TopicRelations.showCompare([a, b]), fixture);
  assert.strictEqual(await page.locator('#relations-tabs button').allTextContents().then((v) => v.join(',')), '共有 1,A 独有 1,B 独有 1');
  for (const tab of ['common', 'left', 'right']) {
    await page.locator(`#relations-tabs [data-mode=${tab}]`).click();
    assert.strictEqual(await page.locator('#relations-list .relations-row').count(), 1);
  }
  await page.locator('#relations-list').getByRole('button', { name: '预览' }).click();
  assert(await page.locator('#relations-video').isVisible());
  for (const width of [1100, 480]) {
    await page.setViewportSize({ width, height: 720 });
    const box = await page.locator('#topic-relations-dialog').boundingBox();
    assert(box.x >= 15 && box.x + box.width <= width - 15, '比较面板不超出视口');
    assert(await page.locator('#topic-relations-dialog').evaluate((el) => el.scrollWidth <= el.clientWidth));
    await page.screenshot({ path: path.join(os.tmpdir(), `eagle-result-relations-${width}.png`) });
  }
  await page.locator('#relations-right').selectOption(fixture.a);
  assert((await page.locator('#relations-status').textContent()).includes('不同的主题'));
  assert.strictEqual(await page.locator('#relations-list .relations-row').count(), 0);
  await page.locator('#relations-right').selectOption(fixture.b);
  await page.locator('#relations-close').click();
  assert.strictEqual(await page.evaluate(() => JSON.stringify([...window.__files])), fixture.files, '筛选、归属、比较及预览不写仓库');
  assert.strictEqual(await page.evaluate(() => window.__requests.length), fixture.requests, '组合筛选和比较不重新推理');
  await page.evaluate(({ a, b }) => TopicRelations.showCompare([a, b]), fixture);
  await page.evaluate(async ({ a, b, matches }) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const left = archive.list().entries.find((entry) => entry.id === a);
    archive.removeMatches(a, [ArchiveStore.sceneKey(matches[0])], left.updatedAt, left.revision || 0);
    const right = archive.list().entries.find((entry) => entry.id === b);
    await archive.hydrateEntry(right);
    archive.replace({ ...right, name: '组合比较 B 改名' }, right.updatedAt);
  }, fixture);
  await page.locator('#relations-reload').click();
  await page.waitForFunction(() => document.querySelector('#relations-tabs button')?.textContent === '共有 0');
  assert.strictEqual(await page.locator('#relations-tabs button').allTextContents().then((v) => v.join(',')), '共有 0,A 独有 1,B 独有 2');
  await page.locator('#relations-close').click();
  await closeCompactMenus(page);
  await page.locator('#results .card .name').first().dblclick();
  await page.waitForFunction(() => document.getElementById('preview-membership').textContent === '组合比较 B 改名');
  await page.evaluate(({ a, b }) => TopicRelations.showCompare([a, b]), fixture);
  await page.evaluate(() => { eagle.library.path = 'D:/other-relations.library'; });
  await page.locator('#relations-reload').click();
  assert((await page.locator('#relations-status').textContent()).includes('已切换'));
  await page.locator('#relations-close').click();
  await page.evaluate((source) => { eagle.library.path = 'D:/fixture.library'; Search.restoreState(source); }, fixture.source);
  await page.setViewportSize({ width: 1100, height: 720 });
}

async function runTheme(page, errors) {
  const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
  const setHostTheme = (dark) => page.evaluate((dark) => {
    eagle.app.isDarkColors = () => dark;
    window.__themeChanged();
  }, dark);
  const saveTheme = async (value) => {
    await page.locator('#btn-settings').click();
    await page.locator('#cfg-theme').selectOption(value);
    await page.locator('#btn-save-settings').click();
  };
  assert.strictEqual(await theme(), 'dark', '旧配置默认跟随 Eagle');
  await setHostTheme(false);
  assert.strictEqual(await theme(), 'light');
  await page.locator('#query').fill('城市夜景');
  await page.locator('#btn-search').click();
  await page.waitForFunction(() => Search.getRawMatches().length > 0 && !Search.isBusy());
  const before = await page.evaluate(() => {
    window.__themeCard = document.querySelector('#results .card');
    return { requests: window.__requests.length, matches: Search.getRawMatches().length };
  });
  await saveTheme('dark');
  assert.strictEqual(await theme(), 'dark');
  assert.strictEqual(await page.evaluate(() => getComputedStyle(document.body).backgroundColor), 'rgb(56, 57, 59)');
  assert.strictEqual(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'dark');
  await setHostTheme(false);
  assert.strictEqual(await theme(), 'dark', '手动夜间模式不被 Eagle 主题覆盖');
  await page.screenshot({ path: path.join(os.tmpdir(), 'eagle-night-results.png') });
  await page.locator('#btn-settings').click();
  assert.strictEqual(await page.locator('#cfg-theme').inputValue(), 'dark');
  await page.screenshot({ path: path.join(os.tmpdir(), 'eagle-night-settings.png') });
  await page.locator('#cfg-theme').selectOption('light');
  await page.locator('#btn-cancel-settings').click();
  assert.strictEqual(await theme(), 'dark', '取消不改变外观');
  await page.locator('#btn-settings').click();
  await page.locator('#cfg-theme').selectOption('light');
  await page.evaluate(() => { window.__writeFail = true; });
  await page.locator('#btn-save-settings').click();
  assert.strictEqual(await theme(), 'dark', '写失败不改变外观');
  assert.strictEqual(await page.evaluate(() => Config.get().theme), 'dark');
  assert((await page.locator('#settings-error').textContent()).includes('保存配置失败'));
  await page.evaluate(() => { window.__writeFail = false; });
  await page.locator('#btn-save-settings').click();
  await setHostTheme(true);
  assert.strictEqual(await theme(), 'light', '手动浅色模式不被 Eagle 主题覆盖');
  assert.strictEqual(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme), 'light');
  await saveTheme('auto');
  assert.strictEqual(await theme(), 'dark');
  await setHostTheme(false);
  assert.strictEqual(await theme(), 'light', '跟随模式响应 Eagle 主题事件');
  await saveTheme('dark');
  assert.deepStrictEqual(await page.evaluate(() => ({ requests: window.__requests.length, matches: Search.getRawMatches().length })), before);
  assert(await page.evaluate(() => window.__themeCard === document.querySelector('#results .card')), '切换外观不重建结果');
  await page.evaluate(() => Config.init('/fixture-plugin'));
  await setHostTheme(false);
  assert.strictEqual(await theme(), 'dark', '重新读取配置保留夜间模式');
  await page.setViewportSize({ width: 480, height: 720 });
  await page.locator('#btn-settings').click();
  assert.strictEqual(await page.locator('#cfg-theme').inputValue(), 'dark');
  const bounds = await page.locator('#cfg-theme').boundingBox();
  assert(bounds.x >= 0 && bounds.x + bounds.width <= 480);
  await page.screenshot({ path: path.join(os.tmpdir(), 'eagle-night-settings-narrow.png') });
  assert.deepStrictEqual(errors, []);
  console.log('night theme save, reload, host changes, cancel, write failure and layout smoke passed');
}

module.exports = { runCompactLayoutSmoke, runPreviewPlaybackSmoke, runMediaDragSmoke, runResultRelationsSmoke, runTheme };

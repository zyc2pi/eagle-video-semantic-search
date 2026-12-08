const assert = require('assert');
const path = require('path');
const { openWarehouseBatchMenu, ensureSearchResults, revealControl, closeCompactMenus } = require('./helpers');

async function runCategoryPickerSmoke(page) {
  const fixture = await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    ['风景', '人物', '天空'].forEach((name) => archive.category('add', '', name));
    const entry = archive.add({ name: '分类交互主题', matches: [], view: { minDur: 0, sortBy: 'sim', grouped: true },
      recipe: { kind: 'text', query: 'fixture', config: SearchRecipe.options(Config.get()),
        scope: { mode: 'all' }, time: { mode: 'all' }, library: eagle.library.path } });
    return { id: entry.id, library: eagle.library.path, requests: window.__requests.length };
  });
  await page.evaluate(() => Warehouse.open());
  const dialog = page.locator('.warehouse-batch-dialog');
  const openBatch = async () => {
    await page.locator('.warehouse-card-open').first().click({ button: 'right' });
    await page.getByRole('menuitem', { name: '批量修改分类', exact: true }).click();
  };
  const confirm = async () => {
    await dialog.getByRole('button', { name: '确认', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
  };
  const categories = () => page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().categories);
  await openBatch();
  await dialog.locator('input').fill('取消不创建');
  await page.keyboard.press('Enter');
  assert((await dialog.locator('.category-picker-selected').textContent()).includes('确认后创建'));
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.strictEqual((await categories()).length, 3);
  await openBatch();
  await dialog.getByRole('button', { name: '风景', exact: true }).click();
  await confirm();
  await openBatch();
  await dialog.locator('input').fill('雨夜');
  await confirm();
  assert.strictEqual((await categories()).length, 4);
  await openBatch();
  assert.deepStrictEqual(await dialog.getByRole('group', { name: '最近使用', exact: true }).locator('button').allTextContents(), ['雨夜', '风景']);
  await page.setViewportSize({ width: 360, height: 600 });
  const narrowBox = await dialog.boundingBox();
  assert(narrowBox.x >= 0 && narrowBox.x + narrowBox.width <= 360, '窄窗分类面板不溢出');
  await page.setViewportSize({ width: 1100, height: 720 });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; document.body.dataset.theme = 'light'; });
  if (process.env.WAREHOUSE_CATEGORY_SCREENSHOT) await page.screenshot({ path: process.env.WAREHOUSE_CATEGORY_SCREENSHOT });
  await dialog.locator('input').fill('  风景  ');
  assert.strictEqual(await dialog.locator('.category-picker-create').count(), 0);
  await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
  await confirm();
  assert.strictEqual((await categories()).length, 4, '相同名称复用已有分类');
  await openBatch();
  assert.deepStrictEqual(await dialog.getByRole('group', { name: '最近使用', exact: true }).locator('button').allTextContents(), ['风景', '雨夜']);
  await dialog.locator('input').fill('写盘失败分类');
  await page.evaluate(() => { window.__writeFail = true; });
  await dialog.getByRole('button', { name: '确认', exact: true }).click();
  assert((await dialog.locator('.warehouse-batch-status').textContent()).includes('模拟写盘失败'));
  assert.strictEqual((await categories()).length, 4);
  await page.evaluate(() => { window.__writeFail = false; });
  await dialog.getByRole('button', { name: '重试失败项', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.strictEqual((await categories()).length, 5);
  await page.locator('.warehouse-card-actions').first().getByRole('button', { name: '编辑', exact: true }).click();
  await page.locator('#entry-category input').fill('编辑新分类');
  await page.locator('#entry-submit').click();
  await page.waitForFunction(() => !document.getElementById('warehouse-editor').open);
  const saved = await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path).list();
    return { category: archive.categories.find((item) => item.id === archive.entries[0].categoryId)?.name,
      recent: JSON.parse(localStorage.getItem(`eagle-semantic-recent-categories:${SearchRecipe.normalize(eagle.library.path)}`)) };
  });
  assert.strictEqual(saved.category, '编辑新分类');
  assert.strictEqual(saved.recent.length, 4);
  await openBatch();
  await dialog.locator('input').fill('跨库禁止');
  await page.evaluate(() => { eagle.library.path = 'D:/other-category.library'; });
  await dialog.getByRole('button', { name: '确认', exact: true }).click();
  assert((await dialog.locator('.warehouse-batch-status').textContent()).includes('素材库已切换'));
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    archive.category('add', '', '另一库分类');
    archive.add({ name: '另一库主题', matches: [], recipe: {}, view: {} });
    return Warehouse.open();
  });
  await openBatch();
  assert.strictEqual(await dialog.getByRole('group', { name: '最近使用', exact: true }).count(), 0);
  assert.strictEqual(await dialog.getByRole('button', { name: '风景', exact: true }).count(), 0);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.strictEqual(await page.evaluate(() => window.__requests.length), fixture.requests, '分类操作不触发搜索');
}

async function runWarehouseSelectionSmoke(page) {
  const fixture = await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    archive.category('add', '', '框选分类');
    for (let i = 0; i < 12; i++) archive.add({ name: `框选主题 ${i}`, categoryId: '',
      recipe: { kind: 'text', query: 'fixture' }, view: {}, matches: [] });
    return { category: archive.list().categories[0].id, library: eagle.library.path };
  });
  await page.evaluate(() => Warehouse.open());
  assert.strictEqual(await page.locator('#warehouse-compare, #topic-compare, #warehouse-batch-category').count(), 0);
  const grid = page.locator('#warehouse-grid');
  const cards = page.locator('.warehouse-card');
  const count = () => page.locator('.warehouse-card.selected').count();
  const geometry = () => grid.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const first = element.querySelectorAll('.warehouse-card')[0].getBoundingClientRect();
    const second = element.querySelectorAll('.warehouse-card')[1].getBoundingClientRect();
    return { start: { x: second.right + 2, y: second.bottom + 3 },
      end: { x: first.left + 10, y: first.top + 10 },
      blank: { x: rect.left + element.clientWidth - 2, y: rect.top + 20 }, bottom: rect.bottom };
  });
  const dragTwo = async (cancel = false) => {
    await grid.evaluate((element) => { element.scrollTop = 0; });
    const points = await geometry();
    await page.mouse.move(points.start.x, points.start.y);
    await page.mouse.down();
    await page.mouse.move(points.end.x, points.end.y, { steps: 8 });
    assert.strictEqual(await count(), 2);
    assert(await page.locator('.warehouse-selection-box').isVisible());
    if (cancel) await page.keyboard.press('Escape');
    await page.mouse.up();
    assert.strictEqual(await page.locator('.warehouse-selection-box').count(), 0);
  };
  const before = await page.evaluate(() => ({ files: JSON.stringify([...window.__files]), requests: window.__requests.length }));
  await dragTwo();
  assert.strictEqual(await page.locator('#warehouse-selection-count').textContent(), '已选择 2 个主题');
  assert.strictEqual(await page.evaluate(() => document.body.dataset.page), 'warehouse', '框选松手不打开主题');
  assert.deepStrictEqual(await page.evaluate(() => ({ files: JSON.stringify([...window.__files]), requests: window.__requests.length })), before);
  // 空白右键保留框选集合；删除需明确确认，取消不改数据。
  let points = await geometry();
  await page.mouse.click(points.blank.x, points.blank.y, { button: 'right' });
  assert.deepStrictEqual(await page.getByRole('menuitem').allTextContents(), ['批量修改分类', '删除所选主题']);
  assert.strictEqual(await count(), 2);
  await page.getByRole('menuitem', { name: '删除所选主题', exact: true }).click();
  const dialog = page.locator('.warehouse-batch-dialog');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  assert.deepStrictEqual(await page.evaluate(() => ({ files: JSON.stringify([...window.__files]), requests: window.__requests.length })), before);
  // Ctrl 框选可追加；Esc 恢复框选开始前的集合。
  await cards.nth(2).locator('.warehouse-card-open').click({ modifiers: ['Control'] });
  assert.strictEqual(await count(), 3);
  await dragTwo(true);
  assert.strictEqual(await count(), 3);
  await page.keyboard.down('Control');
  await grid.evaluate((element) => { element.scrollTop = 0; });
  points = await geometry();
  await page.mouse.move(points.start.x, points.start.y);
  await page.mouse.down();
  await page.mouse.move(points.end.x, points.end.y, { steps: 5 });
  await page.mouse.up();
  await page.keyboard.up('Control');
  assert.strictEqual(await count(), 3);
  await page.mouse.click(points.blank.x, points.blank.y);
  assert.strictEqual(await count(), 0);
  // 列表视图使用同一框选逻辑。
  await page.locator('#warehouse-view-list').click();
  await dragTwo();
  await openWarehouseBatchMenu(page);
  await dialog.locator(`.category-picker-option[data-category-id="${fixture.category}"]`).click();
  await dialog.getByRole('button', { name: '确认', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.strictEqual(await count(), 0);
  assert.strictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list()
    .entries.filter((entry) => entry.categoryId).length), 2);
  // 写盘失败保留选择，重试只操作原集合；成功进入回收站。
  await dragTwo();
  const selectedIds = await page.locator('.warehouse-card.selected').evaluateAll((elements) => elements.map((element) => element.dataset.entryId));
  await openWarehouseBatchMenu(page, '删除所选主题');
  await page.evaluate(() => { window.__writeFail = true; });
  await dialog.getByRole('button', { name: '确认', exact: true }).click();
  assert((await dialog.textContent()).includes('失败 2 个'));
  assert.strictEqual(await count(), 2);
  await page.evaluate(() => { window.__writeFail = false; });
  await dialog.getByRole('button', { name: '重试失败项', exact: true }).click();
  await dialog.waitFor({ state: 'detached' });
  assert.strictEqual(await cards.count(), 10);
  const trashIds = await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().trash.map((item) => item.entry.id));
  assert.deepStrictEqual(trashIds.sort(), selectedIds.sort());
  // 部分冲突只删除未变化主题，保留冲突项供重新核对。
  await dragTwo();
  await openWarehouseBatchMenu(page, '删除所选主题');
  await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const id = document.querySelector('.warehouse-card.selected').dataset.entryId;
    const entry = archive.list().entries.find((value) => value.id === id);
    archive.setFavorite(id, true, entry.updatedAt, entry.revision);
  });
  await dialog.getByRole('button', { name: '确认', exact: true }).click();
  assert((await dialog.textContent()).includes('已删除 1 个主题，失败 1 个'));
  assert(await dialog.getByRole('button', { name: '重试失败项', exact: true }).isDisabled());
  assert.strictEqual(await count(), 1);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await page.evaluate(() => Warehouse.open());
  // 跨库确认不得写入任意一库。
  await openWarehouseBatchMenu(page, '删除所选主题');
  const crossBefore = await page.evaluate(() => JSON.stringify([...window.__files]));
  await page.evaluate(() => { eagle.library.path = 'D:/different.library'; });
  await dialog.getByRole('button', { name: '确认', exact: true }).click();
  assert((await dialog.textContent()).includes('素材库已切换'));
  assert.strictEqual(await page.evaluate(() => JSON.stringify([...window.__files])), crossBefore);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await page.evaluate((library) => { eagle.library.path = library; }, fixture.library);
  await page.evaluate(() => Warehouse.open());
  // 持续拖到下沿时自动滚动，松手后停止并清理框选层。
  await grid.evaluate((element) => { element.scrollTop = 0; });
  points = await geometry();
  await page.mouse.move(points.blank.x, points.blank.y);
  await page.mouse.down();
  await page.mouse.move(points.end.x, points.bottom - 2, { steps: 6 });
  await page.waitForFunction(() => document.getElementById('warehouse-grid').scrollTop > 80);
  await page.mouse.up();
  assert.strictEqual(await page.locator('.warehouse-selection-box').count(), 0);
  assert((await count()) >= 3);
  // 进出「全部主题」（侧栏入口与返回仓库）及往返同一未变更主题应复用既有 DOM，不清空重建。
  await page.evaluate(() => { window.__allTopicsCard = document.querySelector('#warehouse-grid .warehouse-card'); });
  await page.locator('.warehouse-card-open').first().click();
  await page.waitForFunction(() => document.body.dataset.page === 'search' && document.body.dataset.topic === 'true');
  await page.evaluate(() => { window.__allTopicsResult = document.querySelector('#results .card'); });
  await page.locator('#btn-archives').click();
  await page.waitForFunction(() => document.body.dataset.page === 'warehouse');
  assert.strictEqual(await page.evaluate(() => document.querySelector('#warehouse-grid .warehouse-card') === window.__allTopicsCard), true,
    '从主题点击侧栏「全部主题」应复用现有卡片 DOM');
  await page.locator('.warehouse-card-open').first().click();
  await page.waitForFunction(() => document.body.dataset.page === 'search' && document.body.dataset.topic === 'true');
  assert.strictEqual(await page.evaluate(() => !window.__allTopicsResult || document.querySelector('#results .card') === window.__allTopicsResult), true,
    '再次进入未变更的同一主题应复用结果 DOM');
  await page.locator('#topic-back').click();
  await page.waitForFunction(() => document.body.dataset.page === 'warehouse');
  assert.strictEqual(await page.evaluate(() => document.querySelector('#warehouse-grid .warehouse-card') === window.__allTopicsCard), true,
    '点击「返回仓库」应复用现有卡片 DOM');
  if (process.env.WAREHOUSE_SCREENSHOT) await page.screenshot({ path: process.env.WAREHOUSE_SCREENSHOT });
}

async function runWarehouseUsabilitySmoke(page) {
  const warehouseQuery = await page.locator('#warehouse-query').inputValue();
  const fixture = await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const recipe = SearchRecipe.capture('text', '交互测试', null, {
      config: Config.get(), scope: { mode: 'all' }, time: { mode: 'all' }, library: eagle.library.path,
    }, 11);
    const matches = Array.from({ length: 180 }, (_, index) => ({
      video_path: `D:/fixture/${index < 100 ? 'a' : index < 150 ? 'b' : 'c'}.mp4`, eagleItemId: index < 100 ? 'a' : index < 150 ? 'b' : 'c',
      video_name: index < 100 ? '城市街道' : index < 150 ? '旧素材' : '新加入夜景', start_frame: index * 150, end_frame: index * 150 + 100,
      original_start_frame: index * 150, original_end_frame: index * 150 + 100,
      fps: 25, duration_seconds: 4, similarity: 20,
    }));
    for (const [index, value, mode] of [[30, 30.25, 'top'], [33, 9.2, 'custom']]) {
      matches[index].similarity = value;
      matches[index].manualScore = { value, mode, scoredAt: new Date().toISOString() };
    }
    const view = { minDur: 0, sortBy: 'sim', grouped: false };
    const main = archive.add({ name: '交互测试主主题', recipe, view, matches });
    archive.add({ name: '交互测试另一主题', recipe, view, matches: matches.slice(0, 3) });
    for (let index = 0; index < 75; index++) archive.add({ name: `位置测试 ${String(index).padStart(2, '0')}`, recipe, view, matches: matches.slice(0, 1) });
    window.__usabilityFixture = { main, matches };
    return { id: main.id, library: eagle.library.path, manualKeys: [matches[30], matches[33]].map(ArchiveStore.sceneKey) };
  });
  const openTopic = async (name) => {
    if (await page.evaluate(() => document.body.dataset.page !== 'warehouse')) await page.locator('#btn-archives').click();
    await page.locator('#warehouse-query').fill(name);
    const card = page.locator('.warehouse-card').filter({ has: page.getByRole('heading', { name, exact: true }) });
    await card.locator('.warehouse-card-open').click();
    await page.waitForFunction((expected) => !Search.isBusy() && document.body.dataset.page === 'search'
      && document.getElementById('topic-name').textContent === expected, name);
  };
  const persisted = () => page.evaluate(async (id) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.list().entries.find((value) => value.id === id);
    await archive.hydrateEntry(entry); return entry;
  }, fixture.id);
  const selectKey = (key) => page.evaluate((wanted) => {
    const card = [...document.querySelectorAll('#results .card')].find((value) => value.dataset.sceneKey === wanted);
    if (!card) throw new Error('测试片段未显示');
    if (!card.querySelector('.pick').checked) card.querySelector('.pick').click();
  }, key);
  await openTopic('交互测试主主题');
  const localBefore = await page.evaluate(() => ({ files: JSON.stringify([...window.__files]), requests: window.__requests.length }));
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await revealControl(page, '#topic-scene-query');
  await page.locator('#topic-scene-query').fill('城市街道');
  await page.waitForFunction(() => Search.getAllMatches().length === 100);
  await revealControl(page, '#topic-scene-source');
  await page.locator('#topic-scene-source').selectOption('manual');
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 2);
  await revealControl(page, '#topic-scene-source');
  await page.locator('#topic-scene-source').selectOption('auto');
  assert.strictEqual(await page.evaluate(() => Search.getAllMatches().length), 98);
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()), null, '查找清除隐藏片段的勾选');
  await revealControl(page, '#topic-scene-query');
  await page.locator('#topic-scene-query').fill('没有这段视频');
  await page.waitForFunction(() => Search.getAllMatches().length === 0);
  assert((await page.locator('#empty-state').textContent()).includes('组合筛选'));
  await page.locator('#topic-back').click();
  await openTopic('交互测试另一主题');
  assert.strictEqual(await page.locator('#topic-scene-query').inputValue(), '', '不同主题的查找条件隔离');
  await page.locator('#topic-back').click();
  await openTopic('交互测试主主题');
  assert.strictEqual(await page.locator('#topic-scene-query').inputValue(), '没有这段视频');
  await revealControl(page, '#topic-scene-query');
  await page.locator('#topic-scene-query').fill('城市街道');
  await revealControl(page, '#topic-scene-source');
  await page.locator('#topic-scene-source').selectOption('manual');
  await page.waitForFunction(() => Search.getAllMatches().length === 2);
  assert.deepStrictEqual(await page.evaluate(() => ({ files: JSON.stringify([...window.__files]), requests: window.__requests.length })), localBefore,
    '主题内查找与切换零写盘、零搜索请求');

  for (const key of fixture.manualKeys) await selectKey(key);
  await revealControl(page, '#btn-topic-score');
  await page.locator('#btn-topic-score').click();
  assert.strictEqual(await page.locator('#manual-add-title').textContent(), '调整当前主题评分');
  assert(await page.locator('#manual-add-target').isDisabled());
  assert(!(await page.locator('#manual-add-target-query').isVisible()));
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '30.25');
  await page.locator('#manual-add-next').click();
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '9.2');
  await page.locator('#manual-add-cancel').click();
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 2);
  const scoreBefore = await persisted();
  await revealControl(page, '#btn-topic-score');
  await page.locator('#btn-topic-score').click();
  await page.locator('#manual-add-score').fill('15.6');
  await page.locator('#manual-add-next').click();
  await page.locator('#manual-add-score').fill('14.2');
  await page.evaluate(() => { window.__writeFail = true; });
  await page.locator('#manual-add-submit').click();
  assert((await page.locator('#manual-add-status').textContent()).includes('模拟写盘失败'));
  assert.deepStrictEqual(await persisted(), scoreBefore);
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches().length), 2);
  await page.evaluate(() => { window.__writeFail = false; });
  await page.locator('#manual-add-submit').click();
  assert(!(await page.locator('#manual-add-dialog').isVisible()));
  const scored = await persisted();
  assert.deepStrictEqual(scored.matches.filter((match) => match.manualScore).map((match) => match.similarity), [15.6, 14.2]);
  assert.strictEqual(scored.updatedAt, scoreBefore.updatedAt);
  assert.strictEqual(scored.matches.length, 180);
  assert.strictEqual(await page.locator('#topic-scene-query').inputValue(), '城市街道');
  assert.strictEqual(await page.evaluate(() => Search.getSelectedMatches()), null);

  await selectKey(fixture.manualKeys[0]);
  await revealControl(page, '#btn-topic-score');
  await page.locator('#btn-topic-score').click();
  await page.locator('#manual-add-score').fill('16.7');
  await page.evaluate((id) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.list().entries.find((value) => value.id === id);
    archive.replace(entry, entry.updatedAt);
  }, fixture.id);
  await page.locator('#manual-add-submit').click();
  assert((await page.locator('#manual-add-status').textContent()).includes('刷新参考'));
  await page.locator('#manual-add-refresh').click();
  await page.waitForFunction(() => document.getElementById('manual-add-status').textContent.includes('参考已刷新'));
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '16.7');
  await page.locator('#manual-add-submit').click();
  await selectKey(fixture.manualKeys[0]);
  await revealControl(page, '#btn-topic-score');
  await page.locator('#btn-topic-score').click();
  await page.evaluate(({ id, key }) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const entry = archive.list().entries.find((value) => value.id === id);
    archive.removeMatches(id, [key], entry.updatedAt, entry.revision || 0);
  }, { id: fixture.id, key: fixture.manualKeys[0] });
  await page.locator('#manual-add-refresh').click();
  await page.waitForFunction(() => document.getElementById('manual-add-status').dataset.error === 'true');
  assert(await page.locator('#manual-add-submit').isDisabled(), '已移除片段不能被评分操作重新加入');
  assert.strictEqual((await persisted()).removedMatches.length, 1);
  await page.locator('#manual-add-cancel').click();
  await page.locator('#topic-back').click();
  await openTopic('交互测试主主题');
  await revealControl(page, '#topic-scene-source');
  await page.locator('#topic-scene-source').selectOption('auto');
  await closeCompactMenus(page);
  await page.locator('#results .pick').first().check();
  await revealControl(page, '#btn-topic-score');
  await page.locator('#btn-topic-score').click();
  assert.strictEqual(await page.locator('#manual-add-score').inputValue(), '', '直接改分也不自动沿用机器分数');
  await page.locator('#manual-add-score').fill('8.4');
  await page.evaluate(() => { eagle.library.path = 'D:/other-score.library'; });
  await page.locator('#manual-add-submit').click();
  assert((await page.locator('#manual-add-status').textContent()).includes('素材库已改变'));
  await page.evaluate((library) => { eagle.library.path = library; }, fixture.library);
  await page.locator('#manual-add-submit').click();
  assert.strictEqual((await persisted()).matches.filter((match) => match.manualScore).length, 2);

  await page.locator('#topic-back').click();
  await page.locator('#warehouse-query').fill('位置测试');
  await page.locator('#warehouse-view-list').click();
  await page.waitForFunction(() => document.querySelectorAll('.warehouse-card').length === 60);
  await page.locator('.warehouse-load-more').click();
  assert.strictEqual(await page.locator('.warehouse-card').count(), 75);
  const gridTop = await page.evaluate(() => {
    const grid = document.getElementById('warehouse-grid');
    const target = grid.querySelectorAll('.warehouse-card')[50];
    window.__reusedWarehouseCard = target;
    grid.scrollTop += target.getBoundingClientRect().top - grid.getBoundingClientRect().top - 12;
    return grid.scrollTop;
  });
  await page.locator('.warehouse-card-open').nth(50).click();
  await page.waitForFunction(() => document.body.dataset.page === 'search' && document.body.dataset.topic === 'true');
  await page.evaluate(() => { window.__reusedTopicCard = document.querySelector('#results .card'); });
  await page.locator('#topic-back').click();
  await page.waitForFunction((top) => document.querySelectorAll('.warehouse-card').length === 75
    && Math.abs(document.getElementById('warehouse-grid').scrollTop - top) < 2, gridTop);
  assert.strictEqual(await page.evaluate(() => document.querySelectorAll('.warehouse-card')[50] === window.__reusedWarehouseCard), true,
    '返回仓库时未变更的卡片 DOM 应直接复用而非清空重载');
  assert(await page.locator('#browse-position-notice').isVisible());
  await page.waitForFunction(() => document.getElementById('browse-position-notice').classList.contains('hidden'), null, { timeout: 4000 });
  await page.locator('.warehouse-card-open').nth(50).click();
  await page.waitForFunction(() => document.body.dataset.page === 'search' && document.body.dataset.topic === 'true');
  assert.strictEqual(await page.evaluate(() => !window.__reusedTopicCard || document.querySelector('#results .card') === window.__reusedTopicCard), true,
    '重新进入未变更的同一主题应直接复用结果 DOM');
  await page.locator('#topic-back').click();
  await page.waitForFunction(() => document.getElementById('browse-position-notice').classList.contains('visible'));
  await page.locator('#browse-position-top').click();
  assert.strictEqual(await page.locator('#warehouse-grid').evaluate((grid) => grid.scrollTop), 0);

  await openTopic('交互测试主主题');
  await revealControl(page, '#topic-scene-query');
  await page.locator('#topic-scene-query').fill('');
  await revealControl(page, '#topic-scene-source');
  await page.locator('#topic-scene-source').selectOption('all');
  await page.waitForFunction(() => Search.getAllMatches().length === 179);
  for (const total of [120, 179]) {
    await page.locator('#results').evaluate((results) => { results.scrollTop = results.scrollHeight; });
    await page.waitForFunction((count) => document.querySelectorAll('#results .card').length >= count, total);
  }
  const resultTop = await page.evaluate(() => {
    const results = document.getElementById('results');
    const target = results.querySelectorAll('.card')[100];
    results.scrollTop += target.getBoundingClientRect().top - results.getBoundingClientRect().top - 16;
    return results.scrollTop;
  });
  await page.locator('#topic-back').click();
  await openTopic('交互测试另一主题');
  await page.locator('#topic-back').click();
  // 打开主题直接恢复上次位置（TASK-20261030-001），提示仅提供回到顶部。
  await openTopic('交互测试主主题');
  await page.waitForFunction((top) => Math.abs(document.getElementById('results').scrollTop - top) < 2, resultTop);
  assert.strictEqual(await page.locator('#results .card').count(), 179, '恢复分批加载后的结果位置');
  assert(await page.locator('#browse-position-notice').isVisible());
  assert(await page.locator('#browse-position-top').isVisible(), '直接恢复后提示可回到顶部');
  assert(!(await page.locator('#browse-position-resume').isVisible()));
  for (const width of [1100, 480]) {
    await page.setViewportSize({ width, height: 740 });
    assert(await page.locator('#topic-scene-filter').evaluate((element) => element.scrollWidth <= element.clientWidth));
    if (process.env.WAREHOUSE_USABILITY_SCREENSHOT_DIR) await page.screenshot({
      path: path.join(process.env.WAREHOUSE_USABILITY_SCREENSHOT_DIR, `warehouse-usability-${width}.png`),
    });
  }
  await page.setViewportSize({ width: 1100, height: 740 });
  await page.locator('#topic-back').click();
  await openTopic('交互测试主主题');
  await page.waitForFunction(() => document.getElementById('browse-position-notice').classList.contains('hidden'), null, { timeout: 6000 });
  // 中间调整过窗口宽度，按锚点片段恢复后像素位置可能不同，只要求不跳回顶部。
  assert(await page.locator('#results').evaluate((results) => results.scrollTop) > 0, '提示淡出后保持恢复的位置');
  await page.locator('#results').evaluate((results) => { results.scrollTop = 400; });
  await page.locator('#topic-back').click();
  await openTopic('交互测试主主题');
  assert(await page.locator('#browse-position-notice').isVisible());
  await revealControl(page, '#view-sort');
  await page.locator('#view-sort').selectOption('name');
  assert(!(await page.locator('#browse-position-notice').isVisible()), '筛选排序变化清除旧位置入口');
  await revealControl(page, '#view-grouped');
  await page.locator('#view-grouped').check();
  const group = page.locator('#results .vgroup').first();
  await group.locator('.group-load-more').click();
  await page.locator('#results').evaluate((results) => { results.scrollTop = results.scrollHeight; });
  await page.waitForFunction(() => document.querySelectorAll('#results .vgroup').length === 3);
  await closeCompactMenus(page);
  await page.locator('#results .vgroup').nth(1).locator('summary').click();
  const groupState = await page.evaluate(() => [...document.querySelectorAll('#results .vgroup')].map((value) => ({
    path: value.dataset.videoPath, open: value.open, loaded: value.dataset.loaded,
  })));
  await page.locator('#topic-back').click();
  await openTopic('交互测试另一主题');
  await page.locator('#topic-back').click();
  await openTopic('交互测试主主题');
  assert(await page.locator('#view-grouped').isChecked());
  assert.deepStrictEqual(await page.evaluate(() => [...document.querySelectorAll('#results .vgroup')].map((value) => ({
    path: value.dataset.videoPath, open: value.open, loaded: value.dataset.loaded,
  }))), groupState, '恢复分组折叠及每组已加载片段数');
  assert.strictEqual(await page.evaluate(() => window.__requests.length), localBefore.requests, '全部整理与浏览操作不搜索');
  await page.locator('#topic-search').click();
  assert(await page.locator('#result-filter-menu summary').isVisible(), '普通搜索始终提供统一筛选');
  assert.strictEqual(await page.evaluate(() => Search.getArchiveFilter().source), 'all');
  await page.locator('#btn-archives').click();
  await page.locator('#warehouse-query').fill(warehouseQuery);
  await page.locator('#warehouse-view-card').click();
  await page.locator('#topic-search').click();
}

async function runBatchUpdateSmoke(page) {
  await ensureSearchResults(page);
  const ids = await page.evaluate(() => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    archive.category('add', '', '批量父', '');
    const parent = archive.list().categories.find((item) => item.name === '批量父').id;
    archive.category('add', '', '批量子', parent);
    const child = archive.list().categories.find((item) => item.name === '批量子').id;
    const recipe = Search.getRecipe();
    const matches = Search.getRawMatches().map((match) => ({ ...match }));
    const make = (name, categoryId, withRecipe = true) => archive.add({ name, categoryId,
      recipe: withRecipe ? recipe : null, matches, view: { sortBy: 'sim', grouped: false, minDur: 0 } }).id;
    return { parent, child, a: make('批量父主题', parent), b: make('批量子主题', child),
      c: make('批量其他主题', ''), d: make('批量无条件主题', parent, false) };
  });
  const entry = (id) => page.evaluate((id) => ArchiveStore.open(Config.pluginPath(), eagle.library.path)
    .list().entries.find((item) => item.id === id), id);
  const status = () => page.locator('#batch-update-status').textContent();
  const before = { a: await entry(ids.a), b: await entry(ids.b), c: await entry(ids.c) };
  await page.locator('#btn-archives').click();
  await page.locator('#warehouse-query').fill('');
  await page.locator('#warehouse-category').selectOption(ids.parent);
  const button = page.locator('#warehouse-update-all');
  assert.strictEqual(await button.textContent(), '更新该分类全部主题');
  assert(await button.isEnabled());

  // 分类范围含子分类：父、子及无条件主题；无条件主题跳过，只写入勾选的主题。
  await page.evaluate(() => { window.__batchCapable = true; window.__round = 1; SearchCache.clear(); });
  const requests = await page.evaluate(() => window.__requests.length);
  await button.click();
  assert((await status()).includes('3 个主题'), await status());
  await page.locator('#batch-update-start').click();
  await page.waitForFunction(() => document.querySelectorAll('#batch-update-dialog .batch-update-row').length === 2);
  const batchRequests = await page.evaluate((start) => window.__requests.slice(start), requests);
  assert.strictEqual(batchRequests.length, 1, '同模型主题只发一次批量请求');
  assert(batchRequests[0].url.endsWith('/search_batch'));
  assert.strictEqual(batchRequests[0].body.items.length, 2);
  assert.deepStrictEqual([await entry(ids.a), await entry(ids.b)], [before.a, before.b], '确认前不写入');
  await page.locator('#batch-update-dialog .batch-update-row').filter({ hasText: '批量子主题' }).locator('input').uncheck();
  await page.locator('#batch-update-start').click();
  await page.waitForFunction(() => document.getElementById('batch-update-status').textContent.includes('批量更新结束'));
  const summary = await status();
  assert(summary.includes('成功 1') && summary.includes('跳过 1') && summary.includes('未写入 1'), summary);
  const updatedA = await entry(ids.a);
  assert.strictEqual(updatedA.revision, (before.a.revision || 0) + 1);
  assert.notStrictEqual(updatedA.updatedAt, before.a.updatedAt);
  assert.deepStrictEqual(await entry(ids.b), before.b, '未勾选主题不写入');
  assert.deepStrictEqual(await entry(ids.c), before.c, '范围外主题不写入');
  await page.locator('#batch-update-start').click();
  await page.waitForFunction(() => !document.getElementById('batch-update-dialog'));
  assert(await button.isEnabled(), '结束后恢复入口');

  // 版本冲突：计算后主题被其他操作改写，写入失败但不影响其他主题。
  await page.evaluate(() => { window.__batchCapable = false; window.__round = 2; SearchCache.clear(); });
  const fallbackStart = await page.evaluate(() => window.__requests.length);
  await button.click();
  await page.locator('#batch-update-start').click();
  await page.waitForFunction(() => document.querySelectorAll('#batch-update-dialog .batch-update-row').length === 2);
  const fallback = await page.evaluate((start) => window.__requests.slice(start), fallbackStart);
  assert.strictEqual(fallback.length, 2);
  assert(fallback.every(({ url, body }) => url.endsWith('/search') && body.omit_result_groups));
  await page.evaluate(async (id) => {
    const archive = ArchiveStore.open(Config.pluginPath(), eagle.library.path);
    const target = archive.list().entries.find((item) => item.id === id);
    await archive.hydrateEntry(target); archive.replace(target, target.updatedAt);
  }, ids.a);
  await page.locator('#batch-update-start').click();
  await page.waitForFunction(() => document.getElementById('batch-update-status').textContent.includes('批量更新结束'));
  assert((await status()).includes('成功 1') && (await status()).includes('失败 1'), await status());
  assert((await page.locator('#batch-update-dialog details').textContent()).includes('其他操作更新'));
  assert.strictEqual((await entry(ids.b)).matches.length < before.b.matches.length, true, '另一主题照常写入');
  await page.locator('#batch-update-start').click();

  // 全部主题：入口改名；停止后不写入且汇总未计算数量。
  await page.locator('#warehouse-category').selectOption('*');
  assert.strictEqual(await button.textContent(), '全部更新');
  const snapshot = await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries);
  await page.evaluate(() => { window.__batchCapable = true; window.__round = 1; window.__delayNext = true; SearchCache.clear(); });
  await button.click();
  await page.locator('#batch-update-start').click();
  await page.waitForFunction(() => typeof window.__releaseSearch === 'function'
    && window.__requests.at(-1).url.endsWith('/search_batch'));
  await page.locator('#batch-update-cancel').click();
  await page.waitForFunction(() => window.__cancelledBatch === window.__requests.at(-1).body.batch_id);
  await page.evaluate(() => { window.__releaseSearch(); window.__releaseSearch = null; });
  await page.waitForFunction(() => document.getElementById('batch-update-status').textContent.startsWith('已停止'));
  assert((await status()).includes('未计算'), await status());
  await page.locator('#batch-update-start').click();
  assert.deepStrictEqual(await page.evaluate(() => ArchiveStore.open(Config.pluginPath(), eagle.library.path).list().entries), snapshot);

  // 服务离线时禁用入口。
  await page.evaluate(() => window.__serviceCallback('offline', '测试离线'));
  assert(await button.isDisabled());
  await page.evaluate(() => window.__serviceCallback('online', '测试搜索服务已连接'));
  assert(await button.isEnabled());
  await page.evaluate(() => { window.__round = 0; SearchCache.clear(); });
}

module.exports = { runCategoryPickerSmoke, runWarehouseSelectionSmoke, runWarehouseUsabilitySmoke, runBatchUpdateSmoke };

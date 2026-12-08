async function openWarehouseBatchMenu(page, label = '批量修改分类') {
  await page.locator('.warehouse-card.selected .warehouse-card-open').first().click({ button: 'right' });
  await page.getByRole('menuitem', { name: label, exact: true }).click();
}

async function ensureSearchResults(page) {
  if (await page.evaluate(() => Search.getRawMatches().length > 0)) return;
  if (await page.locator('#query').isHidden()) await page.locator('#topic-search').click();
  await page.locator('#query').fill('星空');
  await page.locator('#btn-search').click();
  await page.waitForFunction(() => Search.getRawMatches().length > 0 && !Search.isBusy());
}

async function revealControl(page, selector) {
  const menu = page.locator(selector).locator('xpath=ancestor::details[contains(@class,"compact-menu")]');
  // 「整理所选」在没有选中片段时隐藏入口，此时不展开菜单，由调用方断言按钮不可用或不可见。
  if (await menu.count() && await menu.getAttribute('open') === null
    && await menu.locator('summary').isVisible()) await menu.locator('summary').click();
}

async function closeCompactMenus(page) {
  for (const menu of await page.locator('.compact-menu[open]').all()) await menu.locator('summary').click();
}

async function selectPreviewLayout(page, value) {
  await revealControl(page, '#preview-layout');
  await page.locator('#preview-layout').selectOption(value);
  await closeCompactMenus(page);
}

module.exports = { openWarehouseBatchMenu, ensureSearchResults, revealControl, closeCompactMenus, selectPreviewLayout };

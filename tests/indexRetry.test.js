const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const SearchCache = require('../js/searchCache.js');

class Element {
  constructor(tag = 'div') {
    this.tag = tag; this.children = []; this.open = false; this.disabled = false;
    this.textContent = ''; this.innerHTML = ''; this.style = {}; this.dataset = {};
    this.classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren() { this.children = []; }
  setAttribute() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  remove() {}
}

async function main() {
  const elements = new Map();
  const node = id => { if (!elements.has(id)) elements.set(id, new Element()); return elements.get(id); };
  let scheduled;
  let jobState = 'error';
  let submitted = 0;
  const malicious = '<img src=x onerror="mockAttack()">';
  const library = { id: 'library', path: 'D:/library', index_name: 'eagle_v2_library' };
  const context = {
    require, console: { ...console, error() {} }, SearchCache, clearTimeout: () => { scheduled = null; },
    setTimeout: (callback, ms) => { scheduled = { callback, ms }; return 1; },
    Config: { get: () => ({ scopeMode: 'all', scopeLibrary: library.path, scopeFolderIds: [], scopeExcludeFolderIds: [], modelName: 'model' }) },
    Search: { isBusy: () => false, hasResults: () => false, hasInspirationScope: () => false },
    document: { addEventListener() {}, getElementById: node, querySelectorAll: () => [], body: new Element(), createElement: tag => new Element(tag), createTextNode: text => ({ textContent: text }) },
    window: { addEventListener() {} },
    eagle: { library: { path: library.path }, onPluginCreate() {}, onPluginShow() {}, onPluginRun() {}, onPluginHide() {}, onPluginBeforeExit() {}, onThemeChanged() {}, onLibraryChanged() {} },
    Bridge: {
      resolveLibraryIdentity: async () => library,
      getFolderTree: async () => { throw new Error(malicious); },
      collectLibraryVideos: async () => { throw new Error(malicious); },
    },
    Api: {
      listIndexJobs: async () => [{ job_id: 'failed-job', source: 'semantic-search', state: jobState }],
      retryIndex: async (id, key) => { assert.strictEqual(id, 'failed-job'); assert(key); submitted++; jobState = 'running'; return { job_id: 'retry-job' }; },
      indexStatus: async id => {
        if (id === 'failed-job') return { file_results: [{ path: 'D:/library/bad.mp4', state: 'failed', reason: 'processing failed', retryable: true }] };
        assert.strictEqual(id, 'retry-job');
        return { state: 'error', error: 'partially written failure' };
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/indexer.js'), 'utf8') + '\nthis.Indexer = Indexer;', context);
  for (const name of ['dom', 'libraryTools', 'scopeController']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, `../js/${name}.js`), 'utf8'), context);
  }
  const plugin = fs.readFileSync(path.join(__dirname, '../js/plugin.js'), 'utf8');
  vm.runInContext(plugin.replace('  eagle.onPluginCreate(', '  this.hooks = { openIndexJobs, openScopeDialog, openStats: LibraryTools.openStats, setServiceStatus, countMissingVideos, indexHandlers, autoIndexTick, show: () => { pluginVisible = serviceOnline = true; } };\n  eagle.onPluginCreate('), context);

  SearchCache.clear();
  SearchCache.set({ query: 'before retry' }, [{ id: 1 }]);
  await context.hooks.openIndexJobs();
  const body = node('index-jobs-dialog').children[1];
  const row = body.children[0];
  assert(row.children[2].hidden, '展开后才读取明细并决定是否可以重试');
  row.open = true;
  await row.ontoggle();
  assert(!row.children[2].hidden);
  assert(row.children[1].textContent.includes('failed: D:/library/bad.mp4 — processing failed'), '真实 state/reason 应显示且不得出现 undefined');
  await row.children[2].onclick();
  assert.strictEqual(submitted, 1);
  assert.strictEqual(context.Indexer.isRunning(), true, '任务历史重试必须接入同一 job 监视');
  await assert.rejects(() => context.Indexer.retry('failed-job', 'another-key'), /已有索引任务/);
  assert.strictEqual(submitted, 1, '已监视任务时不能重复提交重试');
  assert.strictEqual(SearchCache.stats().size, 0, '重试提交后不沿用旧缓存');
  assert.strictEqual(node('btn-search').disabled, true, '重试任务运行时搜索按钮禁用');
  SearchCache.set({ query: 'while retrying' }, [{ id: 2 }]);
  await scheduled.callback();
  assert.strictEqual(context.Indexer.isRunning(), false);
  assert.strictEqual(SearchCache.stats().size, 0, '失败终态也必须失效可能已部分写入的索引缓存');

  const terminalStates = [];
  for (const state of ['done', 'cancelled', 'interrupted', 'error']) {
    context.Api.indexStatus = async () => ({ state });
    await context.Indexer.retry('failed-job', 'key-' + state, { onTerminal: result => terminalStates.push(result.state) });
    await scheduled.callback();
    assert.strictEqual(context.Indexer.isRunning(), false);
  }
  context.Api.indexStatus = async () => { const error = new Error('missing job'); error.status = 404; throw error; };
  await context.Indexer.retry('failed-job', 'missing-key', { onTerminal: result => terminalStates.push(result.state) });
  await scheduled.callback();
  assert.deepStrictEqual(terminalStates, ['done', 'cancelled', 'interrupted', 'error', 'unknown'], '所有可能部分写入的终态统一通知');

  context.Api.retryIndex = async () => { throw new Error('响应超时'); };
  await assert.rejects(() => context.Indexer.retry('failed-job', 'original-key'), /超时/);
  assert(context.Indexer.hasPendingJob());
  context.Api.retryIndex = async (_id, key) => {
    assert.strictEqual(key, 'original-key', '重新打开任务历史后仍使用首次重试的幂等键');
    return { job_id: 'retry-job' };
  };
  await context.Indexer.retry('failed-job', 'new-dialog-key');
  await scheduled.callback();
  assert(!context.Indexer.hasPendingJob());

  SearchCache.set({ query: 'old service' }, [{ id: 1 }]);
  context.hooks.setServiceStatus('starting', 'service changed');
  assert.strictEqual(SearchCache.stats().size, 0, '服务重连或重启立即失效缓存');

  await context.hooks.openScopeDialog();
  assert(!node('folder-tree').innerHTML.includes(malicious), '文件夹错误中的 HTML 不可注入');
  assert(node('folder-tree').innerHTML.includes('&lt;img'), '保留转义后的错误内容');
  await context.hooks.openStats();
  assert(!node('stats-body').innerHTML.includes(malicious), '统计错误中的 HTML 不可注入');
  assert(node('stats-body').innerHTML.includes('&lt;img'));

  context.Bridge.collectLibraryVideos = async () => ['a'];
  context.Bridge.summarizeIndexCoverage = (_, [coverage]) => coverage;
  context.Search.findLibraryIndexes = async () => ({ paths: ['idx'], revisions: ['same'] });
  let reads = 0;
  context.Api.indexCoverage = async () => (++reads === 1 ? { missing: 1 } : { skipped: 1 });
  assert.strictEqual((await context.hooks.countMissingVideos()).missing, 1);
  context.hooks.indexHandlers().onTerminal();
  assert.strictEqual((await context.hooks.countMissingVideos()).skipped, 1, '仅跳过清单变化也要刷新');
  let finish;
  context.Api.indexCoverage = () => new Promise((resolve) => { finish = resolve; reads++; });
  const old = context.hooks.countMissingVideos();
  const concurrent = context.hooks.countMissingVideos();
  await new Promise(setImmediate);
  assert.strictEqual(reads, 3, '仅共享同一轮在途查询');
  context.hooks.indexHandlers().onTerminal();
  finish({ missing: 1 });
  for (const result of await Promise.allSettled([old, concurrent])) assert.strictEqual(result.status, 'rejected');
  context.hooks.show();
  context.Config.get = () => ({ autoIndex: true, indexOutcomeLibrary: library.path });
  let starts = 0;
  context.Indexer.start = async () => { starts++; return { started: true, count: 1 }; };
  context.Indexer.hasPendingJob = () => true;
  context.Api.indexCoverage = async () => ({ missing: 1, stale: 0 });
  await context.hooks.autoIndexTick();
  assert.strictEqual(starts, 0, '自动索引不能代替用户重传结果未知的提交');
  context.Indexer.hasPendingJob = () => false;
  await context.hooks.autoIndexTick();
  assert.strictEqual(starts, 1, '无在途任务时仍可自动提交');
  const previous = [];
  const snapshot = { coverageRevision: 'v1', missing: 0 };
  context.Api.indexCoverage = async (_, cached) => { previous.push(cached); return snapshot; };
  await context.hooks.countMissingVideos();
  await context.hooks.countMissingVideos();
  context.hooks.indexHandlers().onTerminal();
  await context.hooks.countMissingVideos();
  assert.deepStrictEqual(previous, [undefined, snapshot, undefined], '复用必须发起条件请求，终态清除快照');
  console.log('index retry monitoring, terminal cache invalidation, service changes and escaped error regression passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });

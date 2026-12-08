const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const os = require('os');
const { EventEmitter } = require('events');

function load(name, context) {
  return vm.runInNewContext(`${fs.readFileSync(path.join(__dirname, '..', 'js', `${name.toLowerCase()}.js`), 'utf8')}\n${name};`, context);
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eagle-reliability-'));
  try {
    let fail = false;
    const proxyFs = { ...fs, renameSync: (...args) => { if (fail) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return fs.renameSync(...args); } };
    const config = load('Config', { require: (name) => name === 'fs' ? proxyFs : require(name), console });
    config.init(root);
    assert.strictEqual(config.get().theme, 'auto');
    assert.throws(() => config.save({ theme: 'unknown' }), /配置选项无效/);
    config.save({ theme: 'dark' });
    config.init(root);
    assert.strictEqual(config.get().theme, 'dark');
    assert.strictEqual(config.get().thumbnailCacheMaxEntries, 5000);
    assert.strictEqual(config.get().thumbnailCacheMaxMB, 128);
    for (const value of [-1, 1.5, 50001, NaN]) assert.throws(() => config.save({ thumbnailCacheMaxEntries: value }));
    for (const value of [-1, 1.5, 1025, NaN]) assert.throws(() => config.save({ thumbnailCacheMaxMB: value }));
    config.save({ thumbnailCacheMaxEntries: 3000, thumbnailCacheMaxMB: 96 });
    config.init(root);
    assert.strictEqual(config.get().thumbnailCacheMaxEntries, 3000);
    assert.strictEqual(config.get().thumbnailCacheMaxMB, 96);
    const beforeScope = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
    config.setScope({ scopeMode: 'exclude', scopeFolderIds: ['parent', 'other'], scopeLibrary: 'D:/fixture.library' });
    assert.strictEqual(config.get().scopeMode, 'exclude');
    assert.strictEqual(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), beforeScope, '范围只修改会话');
    config.save({ threshold: 12 });
    assert(!Object.hasOwn(JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')), 'scopeMode'), '保存其他设置不持久化范围');
    assert.strictEqual(config.get().scopeMode, 'exclude', '保存设置保留当前会话范围');
    config.init(root);
    assert.strictEqual(config.get().scopeMode, 'all');
    assert.deepStrictEqual(Array.from(config.get().scopeFolderIds), []);
    assert.strictEqual(config.get().indexFrameSelection, 'content_adaptive');
    assert.strictEqual(config.get().indexContentMaxFrames, 12);
    assert.throws(() => config.save({ indexContentMaxFrames: 0 }));
    assert.throws(() => config.save({ indexContentMaxFrames: 33 }));
    config.save({ indexFrameSelection: 'dinov3_cses' });
    config.init(root);
    assert.strictEqual(config.get().indexFrameSelection, 'dinov3_cses');
    assert.throws(() => config.save({ indexFrameSelection: 'unknown' }), /配置选项无效/);
    config.save({ visualThreshold: 0 });
    assert.strictEqual(config.get().visualThreshold, 0);
    const previous = fs.readFileSync(path.join(root, 'config.json'), 'utf8');
    fail = true;
    assert.throws(() => config.save({ visualThreshold: 30 }), /旧配置未改变/);
    assert.strictEqual(config.get().visualThreshold, 0);
    assert.strictEqual(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), previous);
    assert.deepStrictEqual(fs.readdirSync(root), ['config.json']);
    fail = false;
    for (const value of [NaN, -1, 121, '30']) assert.throws(() => config.save({ visualThreshold: value }));
    assert.throws(() => config.save({ port: 1.5 }));
    fs.writeFileSync(path.join(root, 'config.json'), '{bad');
    config.init(root);
    assert.match(config.getLoadError(), /原文件已保留/);
    assert.throws(() => config.save({ visualThreshold: 20 }), /禁止覆盖/);
    assert.strictEqual(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), '{bad');
    config.save({ visualThreshold: 0 }, { recover: true });
    assert.strictEqual(config.getLoadError(), '');
    const original = fs.readdirSync(root).find((name) => name.endsWith('.bak'));
    assert.strictEqual(fs.readFileSync(path.join(root, original), 'utf8'), '{bad');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }

  let spawns = 0;
  let spawnArgs = [];
  let failSpawn = true;
  let exitCodeOverride = null;
  let healthy = false;
  let pipeClosures = 0;
  let attachCalls = [];
  let detachCalls = [];
  let attachResponse = { ok: true, status: 200, data: { success: true, managed: true, attached: true } };
  let detachResponse = { ok: true, status: 200, data: { success: true, managed: false } };
  const timers = new Map();
  const states = [];
  const service = load('Service', {
    require: (name) => name === 'fs' ? { existsSync: () => true, openSync: () => { throw new Error('mock'); } }
      : name === 'child_process' ? { spawn: (_exe, args) => {
        spawns += 1;
        spawnArgs.push(args);
        const child = new EventEmitter();
        child.stdin = new EventEmitter();
        child.stdin.end = () => { pipeClosures++; child.emit('exit', 0); };
        child.unref = () => {};
        if (failSpawn) queueMicrotask(() => child.emit('error', new Error('ENOENT')));
        else if (exitCodeOverride !== null) {
          const code = exitCodeOverride;
          exitCodeOverride = null;
          queueMicrotask(() => child.emit('exit', code));
        }
        return child;
      } } : require(name),
    Config: { get: () => ({ projectRoot: 'D:/mock', port: 5006 }), pluginPath: () => 'D:/mock' },
    Api: {
      health: async () => healthy,
      lifecycleAttach: async (payload) => { attachCalls.push(payload); return attachResponse; },
      lifecycleDetach: async (payload, opts) => { detachCalls.push({ payload, opts }); return detachResponse; },
    },
    process: { env: {}, pid: 4321, ppid: 1000, platform: 'win32' }, console,
    setTimeout(fn, ms) { timers.set(ms, fn); return ms; },
    clearTimeout(ms) { timers.delete(ms); },
  });
  const first = service.ensure((s) => states.push(s));
  const second = service.ensure((s) => states.push(s));
  assert.strictEqual(first, second, '并发启动共用 Promise');
  assert.strictEqual(await first, false);
  assert.strictEqual(spawns, 1);
  assert(spawnArgs[0].includes('--plugin-grace-seconds') && spawnArgs[0].includes('30'), '启动参数应传入 30 秒关窗宽限');
  assert.strictEqual(states.filter((s) => s === 'offline').length, 2);

  failSpawn = false;
  const loading = service.resume();
  await new Promise(setImmediate);
  await service.suspend();
  timers.get(2000)();
  assert.strictEqual(await loading, false);
  const reopened = service.resume();
  await new Promise(setImmediate);
  assert.strictEqual(spawns, 2, '重开继续等待已启动的子进程');
  assert(!timers.has(30000), '重开取消释放计时');
  healthy = true;
  timers.get(2000)();
  assert.strictEqual(await reopened, true);
  assert.strictEqual(attachCalls.length, 1, '连接成功后应附着当前窗口 PID');
  assert.strictEqual(attachCalls[0].plugin_pid, 4321);
  assert.strictEqual(attachCalls[0].grace_seconds, 30);

  // 窗口卸载（点 X）：发 keepalive detach 并关闭管道，不阻塞、不重复发送
  detachCalls = [];
  await service.suspend({ unloading: true });
  await service.suspend({ unloading: true });
  assert.strictEqual(detachCalls.length, 1, '重复卸载通知应幂等');
  assert.strictEqual(detachCalls[0].payload.grace_seconds, 30);
  assert.strictEqual(detachCalls[0].opts.keepalive, true);
  assert.strictEqual(pipeClosures, 1);

  // 宽限期内重开秒连（复用原服务并 attach）
  attachCalls = [];
  assert.strictEqual(await service.resume(), true);
  assert.strictEqual(spawns, 2, '宽限期内重开应直接复用运行中的服务');
  assert.strictEqual(attachCalls.length, 1);

  // 宽限期刚过期撞上 stopping(409)：等待旧服务下线并重新拉起
  attachResponse = { ok: false, status: 409, data: { success: false, managed: true, stopping: true } };
  await service.suspend({ immediate: true });
  const restartAfterStop = service.resume();
  await new Promise(setImmediate);
  healthy = false;
  timers.get(300)?.();
  await new Promise(setImmediate);
  attachResponse = { ok: true, status: 200, data: { success: true, managed: true, attached: true } };
  healthy = true;
  timers.get(2000)?.();
  assert.strictEqual(await restartAfterStop, true);
  assert.strictEqual(spawns, 3, '旧服务正在关闭时应等待退出并拉起新实例');

  // 冷启动并发（单实例锁返回 42）：等待已有实例预热就绪并接管
  await service.suspend({ immediate: true });
  healthy = false;
  exitCodeOverride = 42;
  const raceStart = service.resume();
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  healthy = true;
  timers.get(1000)?.();
  assert.strictEqual(await raceStart, true, '退出码 42 时应继续等待既有冷启动实例就绪');
  await service.suspend({ immediate: true });

  let scheduled = null;
  let failing = true;
  let submitted = 0;
  let rejectPreflight = false;
  const notices = [];
  const indexer = load('Indexer', {
    require, console,
    setTimeout: (callback, ms) => { scheduled = { callback, ms }; return 1; }, clearTimeout: () => { scheduled = null; },
    Config: { get: () => ({ modelName: 'model' }) },
    Bridge: { resolveLibraryIdentity: async () => ({ id: 'library', path: 'D:/library', index_name: 'eagle_v2_library' }), collectLibraryVideos: async () => [{ filePath: 'D:/library/a.mp4' }] },
    Api: {
      listIndexJobs: async () => [],
      startIndex: async () => {
        if (rejectPreflight) throw Object.assign(new Error('请更新并重启配套后端'), { indexNotSubmitted: true });
        submitted += 1;
        return { ok: true, data: { job_id: 'job1' } };
      },
      indexStatus: async (id) => { assert.strictEqual(id, 'job1'); if (failing) throw new Error('offline'); return { state: 'done' }; },
      cancelIndex: async (id) => { assert.strictEqual(id, 'job1'); throw new Error('offline'); },
    },
  });
  assert.strictEqual((await indexer.start('all', { onConnection: (...args) => notices.push(args) })).started, true);
  for (let i = 0; i < 5; i += 1) { const tick = scheduled.callback; scheduled = null; await tick(); assert(scheduled); }
  assert.strictEqual(indexer.isRunning(), true, '掉线时保持未知任务身份，防止重复写入');
  assert(notices.some((value) => value[1].includes('状态未知')));
  assert.strictEqual(scheduled.ms, 30000);
  assert.strictEqual((await indexer.start('all')).started, false);
  assert.strictEqual(submitted, 1);
  assert.strictEqual((await indexer.cancel()).ok, false);
  failing = false;
  await scheduled.callback();
  assert.strictEqual(indexer.isRunning(), false);
  assert.strictEqual(scheduled, null);
  rejectPreflight = true;
  const rejected = await indexer.start('all');
  assert.strictEqual(rejected.started, false);
  assert(!rejected.message.includes('提交结果未知'), '能力检查失败尚未提交，不能保留未知任务');
  assert.strictEqual(submitted, 1);
  console.log('atomic config, shared startup, serial reconnect and targeted cancel tests passed');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });

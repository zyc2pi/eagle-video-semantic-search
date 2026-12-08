/* Background archive processing. Resource decoding and JSON work stay outside
 * the Electron renderer; the store keeps its existing lock/atomic-write rules. */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { parentPort, workerData } = require('worker_threads');

function run(job, port) {
  const fail = (error) => port.postMessage({ ok: false, name: error.name, error: error.message || '仓库后台处理失败' });
  try {
    if (!['export', 'import', 'backups', 'history', 'batch', 'membership'].includes(job?.action)) throw new Error('仓库后台任务无效');
    const source = fs.readFileSync(path.join(job.root, 'js', 'archiveStore.js'), 'utf8');
    const context = { require };
    vm.runInNewContext(`${source}\nthis.archive = ArchiveStore;`, context, { filename: 'archiveStore.js' });
    const store = context.archive.open(job.root, job.library);
    const actions = { export: () => store.exportBundle(), import: () => store.importBundle(job.text, job.options),
      backups: () => store.backups(), history: () => store.entryHistory(job.text),
      membership: () => store.membershipIndex() };
    if (job.action === 'batch') {
      const session = store.batchSession(job.pathIds);
      let operation = Promise.resolve();
      let closing = false;
      let requestController;
      if (!parentPort) process.once('disconnect', () => {
        requestController?.abort();
        if (!closing) void operation.finally(() => session.close()).catch(() => {});
      });
      port.on('message', ({ action, args }) => {
        if (action === 'cancelRequest') { requestController?.abort(); return; }
        operation = operation.then(async () => {
          if (!parentPort && !process.connected) return;
          closing = action === 'close';
          try {
            if (!Object.hasOwn(session, action)) throw new Error('仓库批量操作无效');
            if (action === 'requestUpdate') requestController = new AbortController();
            const value = await session[action](...args, ...(requestController ? [requestController.signal] : []));
            port.postMessage({ ok: true, value });
          } catch (error) { fail(error); }
          finally { requestController = null; if (closing) port.close(); }
        });
      });
    } else {
      port.postMessage({ ok: true, value: actions[job.action]() });
      port.close();
    }
  } catch (error) {
    fail(error);
    port.close();
  }
}

if (parentPort) run(workerData, parentPort);
else if (process.send) process.once('message', (job) => run(job, {
  on: process.on.bind(process),
  postMessage: (value) => { if (process.connected) process.send(value, () => {}); },
  close: () => { if (process.connected) process.disconnect(); },
}));

/* Python 搜索服务生命周期：关窗保留30秒，重开取消释放。 */
const Service = (() => {
  const fs = require('fs');
  const path = require('path');
  const { spawn } = require('child_process');

  let pending = null;
  let suspended = false;
  let unloadingNotified = false;
  const ownedServices = new Map();
  let stopping = null;
  let visibilityGeneration = 0;
  let releaseTimer = null;
  const CLOSE_GRACE_MS = 30000;
  const CLOSE_GRACE_SECONDS = CLOSE_GRACE_MS / 1000;
  const ALREADY_RUNNING_EXIT_CODE = 42;
  const subscribers = new Set();
  function notify(state, message) {
    for (const listener of subscribers) { try { listener(state, message); } catch { /* UI 不影响生命周期 */ } }
  }

  function pythonExe(projectRoot) {
    return path.join(projectRoot, 'python', 'python.exe');
  }

  function validateProject(projectRoot) {
    if (!fs.existsSync(path.join(projectRoot, 'text_search.py'))) {
      return `项目路径无效：找不到 text_search.py（${projectRoot}）`;
    }
    if (!fs.existsSync(pythonExe(projectRoot))) {
      return `找不到便携 Python：${pythonExe(projectRoot)}`;
    }
    return null;
  }

  const LOG_MAX_BYTES = 10 * 1024 * 1024;

  function logPath() {
    return path.join(Config.pluginPath(), 'service.log');
  }

  function controlHeaders() {
    const cfg = Config.get();
    const port = cfg.port || 5006;
    try {
      const file = path.join(cfg.projectRoot, 'state', `search-control-${port}.json`);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (record.version !== 1 || record.port !== port || !Number.isSafeInteger(record.pid)
        || typeof record.token !== 'string' || !/^[0-9a-f]{64}$/.test(record.token)) throw new Error();
      return { 'X-Eagle-Control-Token': record.token };
    } catch {
      // Do not echo file contents or secret values into UI/errors/logs.
      throw new Error('搜索服务控制凭据不可用，请确认项目路径并启动配套新版后端');
    }
  }

  function lifecyclePayload(graceSeconds) {
    const payload = {};
    if (typeof process !== 'undefined' && Number.isSafeInteger(process.pid) && process.pid > 0) {
      payload.plugin_pid = process.pid;
    }
    if (graceSeconds !== undefined) payload.grace_seconds = graceSeconds;
    return payload;
  }

  async function attachLifecycle() {
    if (typeof Api === 'undefined' || typeof Api.lifecycleAttach !== 'function') return null;
    try {
      const resp = await Api.lifecycleAttach(lifecyclePayload(CLOSE_GRACE_SECONDS));
      if (resp?.status === 409 && resp.data?.stopping) return { managed: true, stopping: true };
      if (resp?.ok && resp.data?.managed) return { managed: true, attached: true };
    } catch { /* 旧版后端或外部共享服务不支持生命周期附着时忽略 */ }
    return null;
  }

  async function detachLifecycle({ graceSeconds = CLOSE_GRACE_SECONDS, keepalive = false } = {}) {
    if (typeof Api === 'undefined' || typeof Api.lifecycleDetach !== 'function') return null;
    try {
      const resp = await Api.lifecycleDetach(lifecyclePayload(graceSeconds), { keepalive });
      if (keepalive) return { ok: true, keepalive: true };
      if (resp?.ok && resp.data?.managed) return { managed: true, ok: true };
    } catch { /* 后端未就绪或旧版后端时由管道/超时兜底 */ }
    return null;
  }

  async function waitForServiceDown(timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline && !suspended) {
      if (!(await Api.health())) return true;
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return false;
  }

  function spawnService(projectRoot, port) {
    const env = { ...process.env, PYTHONPATH: projectRoot, PYTHONUTF8: '1' };
    const key = (Config.get().deepseekKey || '').trim();
    if (key) env.DEEPSEEK_API_KEY = key; // AI 查询增强用（config.json 里的 profile 读此变量）

    // 服务输出落到日志文件（超过 10MB 时轮转清空），排障时设置页可直接打开
    let stdio = 'ignore';
    let fd = null;
    try {
      const lp = logPath();
      try {
        if (fs.existsSync(lp) && fs.statSync(lp).size > LOG_MAX_BYTES) fs.unlinkSync(lp);
      } catch { /* 日志被占用时跳过轮转 */ }
      fd = fs.openSync(lp, 'a');
      fs.writeSync(fd, `\n===== ${new Date().toISOString()} 启动服务 =====\n`);
      stdio = ['pipe', fd, fd];
    } catch { /* 日志不可写时退回丢弃输出 */ }

    // 端口跟随设置：text_search.py 已支持 --port（不传则 5006），改端口后自动拉起才能对上健康检查
    const args = [
      'text_search.py', '--port', String(port),
      '--plugin-stdin',
      '--plugin-grace-seconds', String(CLOSE_GRACE_SECONDS),
    ];
    // Eagle 退出由主进程句柄兜底，插件窗口关闭由标准输入管道与宽限期控制。
    if (process.platform === 'win32') args.push('--eagle-host-pid', String(process.ppid));
    let child;
    try { child = spawn(pythonExe(projectRoot), args, {
      cwd: projectRoot,
      detached: true,
      windowsHide: true,
      stdio: stdio === 'ignore' ? ['pipe', 'ignore', 'ignore'] : stdio,
      env,
    }); } finally { if (fd !== null) fs.closeSync(fd); }
    child.stdin.on('error', () => {}); // The backend may exit before the pipe is closed.
    const exit = new Promise((resolve) => {
      const done = (code, message) => {
        if (ownedServices.get(port)?.child === child) ownedServices.delete(port);
        resolve({ code, message });
      };
      child.once('error', () => done(null, '进程无法启动，请检查便携 Python 与文件权限'));
      child.once('exit', (code) => done(code, `服务进程已退出（${code ?? '未知'}），请检查服务日志`));
    });
    const service = { child, exit };
    ownedServices.set(port, service);
    child.unref();
    return service;
  }

  /**
   * 确保服务可用。onStatus(state, message) 回调 UI：
   * state: 'online' | 'starting' | 'offline'
   */
  function ensure(onStatus = () => {}) {
    subscribers.add(onStatus);
    if (!pending) pending = connect().finally(() => { pending = null; subscribers.clear(); });
    return pending;
  }

  async function connect() {
    if (stopping) await stopping;
    if (suspended) return false;
    if (await Api.health()) {
      if (suspended) return false;
      const attached = await attachLifecycle();
      if (suspended) return false;
      if (!attached?.stopping) {
        notify('online', '搜索服务已连接');
        return true;
      }
      // 旧服务已超过 30 秒宽限期正在收尾退出，等它释放完毕后再拉起新实例。
      notify('starting', '等待旧搜索服务释放完毕…');
      await waitForServiceDown();
      if (suspended) return false;
    }
    if (suspended) return false;

    const projectRoot = Config.get().projectRoot;
    const err = validateProject(projectRoot);
    if (err) {
      notify('offline', err);
      return false;
    }

    notify('starting', '正在启动搜索服务（首次需加载模型，约 10~30 秒）…');
    const port = Config.get().port || 5006;
    let service;
    try {
      service = ownedServices.get(port) || spawnService(projectRoot, port);
    } catch (e) {
      notify('offline', '启动服务失败，请检查 Python 路径与文件权限');
      return false;
    }

    const deadline = Date.now() + 120000;
    let waitingExisting = false;
    let waitingSince = 0;
    while (Date.now() < deadline) {
      if (suspended) return false;
      let timer;
      if (!waitingExisting) {
        const failure = await Promise.race([service.exit, new Promise((r) => { timer = setTimeout(r, 2000); })]);
        clearTimeout(timer);
        if (suspended) return false;
        if (failure) {
          if (failure.code === ALREADY_RUNNING_EXIT_CODE) {
            // 另一个搜索服务实例仍在冷启动中（例如刚关窗又秒开），改为等待它就绪并接管。
            waitingExisting = true;
            waitingSince = Date.now();
          } else {
            notify('offline', failure.message);
            return false;
          }
        }
      } else {
        await new Promise((r) => { timer = setTimeout(r, 1000); });
        clearTimeout(timer);
        if (suspended) return false;
      }
      const health = waitingExisting ? await Api.health() : await Promise.race([Api.health(), service.exit]);
      if (suspended) return false;
      if (health && typeof health === 'object') {
        if (health.code === ALREADY_RUNNING_EXIT_CODE) {
          waitingExisting = true;
          waitingSince = Date.now();
          continue;
        }
        notify('offline', health.message);
        return false;
      }
      if (waitingExisting && health !== true && Date.now() - waitingSince >= 15000) {
        // 若占用锁的旧实例异常退出而非继续预热，重新尝试拉起。
        waitingExisting = false;
        try {
          service = ownedServices.get(port) || spawnService(projectRoot, port);
        } catch {
          notify('offline', '启动服务失败，请检查 Python 路径与文件权限');
          return false;
        }
        continue;
      }
      if (health === true) {
        const attached = await attachLifecycle();
        if (suspended) return false;
        if (attached?.stopping) {
          await waitForServiceDown();
          if (suspended) return false;
          waitingExisting = false;
          try {
            service = ownedServices.get(port) || spawnService(projectRoot, port);
          } catch {
            notify('offline', '启动服务失败，请检查 Python 路径与文件权限');
            return false;
          }
          continue;
        }
        notify('online', '搜索服务已连接');
        return true;
      }
    }
    notify('offline', '服务启动超时（120 秒），请检查项目路径与端口设置');
    return false;
  }

  function stopOwnedService({ notifyBackendImmediate = false } = {}) {
    if (stopping) return stopping;
    const services = [...ownedServices.values()];
    if (notifyBackendImmediate) {
      detachLifecycle({ graceSeconds: 0 }).catch(() => {});
    }
    // EOF also works if the renderer disappears before an async HTTP call finishes.
    for (const { child } of services) child.stdin.end();
    stopping = (async () => {
      if (pending) await pending;
      await Promise.all(services.map((service) => service.exit));
      notify('offline', '窗口已关闭，搜索服务已释放');
    })().finally(() => { stopping = null; });
    return stopping;
  }

  function suspend({ immediate = false, unloading = false } = {}) {
    visibilityGeneration++;
    suspended = true;
    if (immediate) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
      return stopOwnedService({ notifyBackendImmediate: true });
    }
    if (unloading) {
      clearTimeout(releaseTimer);
      releaseTimer = null;
      if (unloadingNotified) return Promise.resolve();
      unloadingNotified = true;
      // 窗口关闭/卸载时不强杀：通知后端保留 30 秒宽限期，并结束本窗口管道触发后端倒计时。
      detachLifecycle({ graceSeconds: CLOSE_GRACE_SECONDS, keepalive: true }).catch(() => {});
      for (const { child } of ownedServices.values()) child.stdin.end();
      return Promise.resolve();
    }
    if (!releaseTimer && !stopping) {
      const generation = visibilityGeneration;
      // 窗口仅隐藏（页面仍存活）：先通知后端进入 30 秒宽限期；若后端尚在冷启动或不支持，保留本地 30 秒兜底。
      detachLifecycle({ graceSeconds: CLOSE_GRACE_SECONDS }).then((result) => {
        if (result?.managed && generation === visibilityGeneration && releaseTimer) {
          clearTimeout(releaseTimer);
          releaseTimer = null;
        }
      }).catch(() => {});
      releaseTimer = setTimeout(() => {
        releaseTimer = null;
        stopOwnedService({ notifyBackendImmediate: true })
          .catch((error) => console.warn('[Service] 延迟关闭失败', error));
      }, CLOSE_GRACE_MS);
    }
    return Promise.resolve();
  }

  async function resume(onStatus) {
    const generation = ++visibilityGeneration;
    unloadingNotified = false;
    clearTimeout(releaseTimer);
    releaseTimer = null;
    if (stopping) await stopping;
    if (generation !== visibilityGeneration) return false;
    suspended = false;
    return ensure(onStatus);
  }

  return { ensure, resume, suspend, logPath, controlHeaders };
})();

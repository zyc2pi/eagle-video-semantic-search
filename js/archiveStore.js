/* 每个 Eagle 库独立存储；同目录临时文件 + rename，写入失败不覆盖旧快照。 */
const ArchiveStore = (() => {
  const fs = require('fs');
  const path = require('path');
  const crypto = require('crypto');
  const normalize = (value) => String(value || '').replace(/\//g, '\\').toLowerCase();
  const clone = (value) => JSON.parse(JSON.stringify(value));
  const references = new WeakMap();
  const backupCache = new Map();
  // 未引用资源清理：旧备份被淘汰后其独占的 matches 资源从不回收，会持续累积（实测约一半为孤儿）。
  // 每个资源目录在本进程内至多 6 小时清理一次；只删 24 小时内未被写入或复用的文件，保护其他进程尚未提交的资源。
  const ASSET_NAME = /^[0-9a-f]{64}\.json$/;
  const ASSET_REF = /[0-9a-f]{64}\.json/g;
  const ASSET_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
  const ASSET_SWEEP_GRACE_MS = 24 * 60 * 60 * 1000;
  const assetSweeps = new Map();
  const backupRefCache = new Map(); // 备份文件 -> { size, mtime, refs }，备份不可变，同一进程内只扫描一次
  const coverMatchCache = new Map(); // 不可变 matches 资源路径 -> 首条封面片段摘要（避免反复读盘/解压）
  const COVER_MATCH_CACHE_MAX = 2000;
  function rememberCoverMatch(filename, value) {
    if (coverMatchCache.has(filename)) coverMatchCache.delete(filename);
    coverMatchCache.set(filename, value);
    while (coverMatchCache.size > COVER_MATCH_CACHE_MAX) {
      coverMatchCache.delete(coverMatchCache.keys().next().value);
    }
    return value;
  }
  function readFirstGzipArrayElement(filename) {
    if (!zlib || typeof zlib.createGunzip !== 'function' || typeof fs.createReadStream !== 'function' || !NodeBuffer) {
      return Promise.resolve({ done: false });
    }
    return new Promise((resolve) => {
      const source = fs.createReadStream(filename, { highWaterMark: 8192 });
      const gunzip = zlib.createGunzip({ chunkSize: 8192 });
      const chunks = [];
      let totalBytes = 0;
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        source.destroy();
        gunzip.destroy();
        resolve(result);
      };
      source.on('error', () => finish({ done: false }));
      gunzip.on('error', () => finish({ done: false }));
      gunzip.on('end', () => finish({ done: false }));
      gunzip.on('data', (chunk) => {
        if (settled) return;
        chunks.push(chunk);
        totalBytes += chunk.length;
        try {
          const parsed = parseFirstArrayElement(NodeBuffer.concat(chunks, totalBytes).toString('utf8'));
          if (parsed.done) finish(parsed);
          else if (totalBytes > 256 * 1024) finish({ done: false });
        } catch { finish({ done: false }); }
      });
      source.pipe(gunzip);
    });
  }
  // Only tokens issued by successful in-memory transactions can undo a write.
  // Imports/JSON cannot manufacture a token or expose its retained scene diff.
  const undoTransactions = new WeakMap();

  // 旧分类没有 parentId，仍作为根文件夹；异常归属放回根部，避免整支不可见。
  function categoryTree(categories) {
    const byId = new Map(categories.map((category) => [category.id,
      { ...category, parentId: category.parentId || '', children: [], ids: new Set([category.id]) }]));
    for (const category of byId.values()) {
      const visited = new Set([category.id]);
      let parent = category.parentId;
      while (parent) {
        if (!byId.has(parent) || visited.has(parent)) { category.parentId = ''; break; }
        visited.add(parent); parent = byId.get(parent).parentId;
      }
    }
    const roots = [];
    for (const category of byId.values()) {
      if (category.parentId) byId.get(category.parentId).children.push(category);
      else roots.push(category);
    }
    const items = [];
    const visit = (category, path, depth) => {
      category.path = [...path, category.name].join(' / '); category.depth = depth;
      items.push(category);
      for (const child of category.children) {
        visit(child, [...path, category.name], depth + 1);
        child.ids.forEach((id) => category.ids.add(id));
      }
    };
    roots.forEach((category) => visit(category, [], 0));
    return { roots, byId, items };
  }

  function retainedBytes(value) {
    // Conservative JSON-shaped heap estimate, not a process RSS guarantee.
    let bytes = 0;
    const pending = [value];
    while (pending.length) {
      const current = pending.pop();
      if (typeof current === 'string') bytes += 48 + current.length * 2;
      else if (Array.isArray(current)) {
        bytes += 48 + current.length * 8;
        current.forEach((child) => pending.push(child));
      }
      else if (current && typeof current === 'object') {
        const keys = Object.keys(current);
        bytes += 64 + keys.reduce((sum, key) => sum + 48 + key.length * 2, 0);
        keys.forEach((key) => pending.push(current[key]));
      } else bytes += 8;
    }
    return bytes;
  }

  function coverMatchOf(matches) {
    const first = Array.isArray(matches) ? matches[0] : null;
    if (!first || typeof first.video_path !== 'string' || !first.video_path.trim()) return null;
    const start_frame = Number.isInteger(first.start_frame) ? first.start_frame
      : (Number.isInteger(first.original_start_frame) ? first.original_start_frame : 0);
    const end_frame = Number.isInteger(first.end_frame) ? first.end_frame
      : (Number.isInteger(first.original_end_frame) ? first.original_end_frame : start_frame);
    return { video_path: first.video_path, start_frame, end_frame };
  }

  function summarizeMatches(matches, removed = 0) {
    const coverMatch = coverMatchOf(matches);
    return {
      matches: matches.length,
      videos: new Set(matches.map((m) => m.eagleItemId || normalize(m.video_path))).size,
      removed,
      ...(coverMatch ? { coverMatch } : {}),
    };
  }

  /*
   * 主题资源压缩（TASK-20261208-011）：大资源（matches 等）以 gzip（level 3）存储，实测体积约为原 JSON 的 6～9%，
   * 解压用原生 zlib（16 MB 约 37 ms），同步读取比纯 JSON 慢约 25%，异步读取在线程池解压不占主线程。
   * 资源仍按文件原始字节的 SHA-256 寻址；读取时按 gzip 魔数判断，旧的纯 JSON 资源照常读取。小资源保持纯 JSON。
   */
  let zlib = null;
  try { zlib = require('zlib'); } catch { /* 无 zlib 的受限测试环境自动退回纯 JSON */ }
  let NodeBuffer = typeof Buffer !== 'undefined' ? Buffer : null;
  if (!NodeBuffer) { try { NodeBuffer = require('buffer').Buffer; } catch { /* 同上 */ } }
  const canGzip = !!(zlib && typeof zlib.gzipSync === 'function' && typeof NodeBuffer?.from === 'function');
  const GZIP_MIN_CHARS = 256 * 1024;
  const isGzip = (raw) => typeof raw !== 'string' && raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b;
  function serializeAsset(value) {
    const plain = JSON.stringify(value);
    if (!canGzip || typeof plain !== 'string' || plain.length < GZIP_MIN_CHARS) return plain;
    return zlib.gzipSync(NodeBuffer.from(plain, 'utf8'), { level: 3 });
  }
  function parseAssetRaw(raw) {
    if (!isGzip(raw)) return JSON.parse(raw.toString('utf8'));
    if (!zlib || typeof zlib.gunzipSync !== 'function') throw new Error('当前环境不支持读取压缩仓库资源');
    return JSON.parse(zlib.gunzipSync(raw).toString('utf8'));
  }
  async function parseAssetRawAsync(raw) {
    if (!isGzip(raw)) return JSON.parse(raw.toString('utf8'));
    if (!zlib || typeof zlib.gunzip !== 'function') throw new Error('当前环境不支持读取压缩仓库资源');
    const inflated = await new Promise((resolve, reject) => zlib.gunzip(raw, (error, out) => (error ? reject(error) : resolve(out))));
    return JSON.parse(inflated.toString('utf8'));
  }

  function parseFirstArrayElement(text) {
    let index = 0;
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (text[index] !== '[') return { done: false };
    index += 1;
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (index >= text.length) return { done: false };
    if (text[index] === ']') return { done: true, value: null };
    if (text[index] !== '{') return { done: false };
    const start = index;
    let depth = 0;
    let inString = false;
    let escape = false;
    for (; index < text.length; index += 1) {
      const ch = text[index];
      if (inString) {
        if (escape) escape = false;
        else if (ch === '\\') escape = true;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) return { done: true, value: JSON.parse(text.slice(start, index + 1)) };
      }
    }
    return { done: false };
  }

  function sceneKey(match) {
    return JSON.stringify([
      match.eagleItemId || normalize(match.video_path),
      match.original_start_frame ?? match.start_frame,
      match.original_end_frame ?? match.end_frame,
    ]);
  }

  const pathSceneKey = (match) => sceneKey({ ...match, eagleItemId: undefined });
  function lookupKey(match, byPath = false) {
    const id = (!byPath && match.eagleItemId) || normalize(match.video_path);
    const start = match.original_start_frame ?? match.start_frame;
    const end = match.original_end_frame ?? match.end_frame;
    if (typeof id === 'string' && !id.includes('\0') && Number.isSafeInteger(start) && Number.isSafeInteger(end)) {
      return `${id}\0${start}\0${end}`;
    }
    return byPath ? pathSceneKey(match) : sceneKey(match);
  }

  // 同一份完整 Eagle 清单用于存档和会话，已知 ID 不回退到同路径的其他素材。
  function reconcileVideoReferences(entry, inventory) {
    let changed = false;
    const find = (id, file) => id ? inventory.byId.get(id) : inventory.byPath.get(normalize(file));
    const reconcile = (matches) => (matches || []).flatMap((match) => {
      const item = find(match.eagleItemId, match.video_path);
      if (!item) { changed = true; return []; }
      if (match.video_path === item.filePath && match.eagleItemId === item.id) return [match];
      changed = true;
      return [{ ...match, eagleItemId: item.id, video_path: item.filePath }];
    });
    const oldKeys = new Set(entry.newKeys || entry.addedKeys || []);
    const newKeys = new Set();
    const original = entry.matches || [];
    entry.matches = original.flatMap((match) => {
      const kept = reconcile([match]);
      if (kept.length && oldKeys.has(sceneKey(match))) newKeys.add(sceneKey(kept[0]));
      return kept;
    });
    if (entry.newKeys) entry.newKeys = [...newKeys];
    if (entry.addedKeys) entry.addedKeys = [...newKeys];
    if (oldKeys.size !== newKeys.size) changed = true;
    if (entry.removedMatches) entry.removedMatches = entry.removedMatches.flatMap((record) => {
      const kept = reconcile([record.match]);
      return kept.length ? [{ ...record, match: kept[0], key: sceneKey(kept[0]) }] : [];
    });
    if (entry.recipe) {
      const recipe = clone(entry.recipe);
      if (recipe.refinement) recipe.refinement.scenes = reconcile(recipe.refinement.scenes);
      const payload = recipe.payload || {};
      for (const [idKey, pathKey] of [['sourceItemId', 'video_path'], ['sourceVideoItemId', 'source_video_path']]) {
        if (!recipe[idKey] && !payload[pathKey]) continue;
        recipe.payload = payload;
        const item = find(recipe[idKey], payload[pathKey]);
        if (item) {
          if (recipe[idKey] !== item.id || payload[pathKey] !== item.filePath) changed = true;
          recipe[idKey] = item.id; payload[pathKey] = item.filePath;
        } else {
          delete recipe[idKey]; delete payload[pathKey];
          if (idKey === 'sourceItemId' && !payload.image_base64) recipe.sourceMissing = true;
          changed = true;
        }
      }
      entry.recipe = recipe;
    }
    if (entry.cover && (entry.cover.eagleItemId || entry.cover.videoPath)) {
      const cover = clone(entry.cover);
      const item = find(cover.eagleItemId, cover.videoPath);
      if (!item) { delete cover.eagleItemId; delete cover.videoPath; changed = true; }
      else if (cover.eagleItemId !== item.id || cover.videoPath !== item.filePath) {
        cover.eagleItemId = item.id; cover.videoPath = item.filePath; changed = true;
      }
      entry.cover = cover;
    }
    return changed;
  }
  function validManualScore(match) {
    if (match.manualScore === undefined) return true;
    const score = match.manualScore;
    return score && typeof score === 'object' && !Array.isArray(score)
      && typeof score.value === 'number' && Number.isFinite(score.value) && score.value >= 0
      && ['custom', 'top'].includes(score.mode)
      && typeof score.scoredAt === 'string' && Number.isFinite(Date.parse(score.scoredAt))
      && match.similarity === score.value;
  }
  function validMatch(match, requireBounds = false) {
    if (!match || typeof match !== 'object' || Array.isArray(match)
        || typeof match.video_path !== 'string' || !match.video_path.trim()
        || (match.eagleItemId != null && (typeof match.eagleItemId !== 'string' || !match.eagleItemId))
        || ['start', 'end', 'duration_display'].some((key) => match[key] != null
          && (typeof match[key] !== 'string' || match[key].length > 1024))
        || (match.reviewedAt !== undefined && (typeof match.reviewedAt !== 'string'
          || !Number.isFinite(Date.parse(match.reviewedAt))))
        || !validManualScore(match)) return false;
    if (!requireBounds) return true;
    const start = match.original_start_frame ?? match.start_frame;
    const end = match.original_end_frame ?? match.end_frame;
    return Number.isInteger(start) && start >= 0 && Number.isInteger(end) && end >= start;
  }
  // ID identity survives moves. A path alias is eligible only when one side is
  // legacy (no ID), so two known items sharing a historical path stay distinct.
  function sceneLookup(matches) {
    const exact = new Map();
    let paths;
    let legacyCount = 0;
    const indexed = [];
    const addAlias = (index, match) => {
      const key = lookupKey(match, true);
      const values = paths.get(key) || new Set();
      values.add(index);
      paths.set(key, values);
    };
    const set = (index, match) => {
      const previous = indexed[index];
      if (previous) {
        const previousKey = lookupKey(previous);
        if (exact.get(previousKey) === index) exact.delete(previousKey);
        if (paths) {
          const previousPath = lookupKey(previous, true);
          const aliases = paths.get(previousPath);
          aliases?.delete(index);
          if (aliases?.size === 0) paths.delete(previousPath);
        }
        if (!previous.eagleItemId) legacyCount--;
      }
      indexed[index] = match;
      if (!match.eagleItemId) legacyCount++;
      const exactKey = lookupKey(match);
      if (!exact.has(exactKey)) exact.set(exactKey, index);
      if (paths) addAlias(index, match);
    };
    matches.forEach((match, index) => set(index, match));
    const find = (match) => {
      const direct = exact.get(lookupKey(match));
      if (direct !== undefined) return direct;
      if (match.eagleItemId && !legacyCount) return undefined;
      if (!paths) {
        paths = new Map();
        indexed.forEach((value, index) => addAlias(index, value));
      }
      const aliases = paths.get(lookupKey(match, true));
      if (aliases) for (const index of aliases) {
        if (!match.eagleItemId || !indexed[index].eagleItemId) return index;
      }
      return undefined;
    };
    find.set = set;
    return find;
  }
  function validRemovedMatches(value) {
    const keys = new Set();
    return Array.isArray(value) && value.every((record) => {
      const match = record?.match;
      const start = match?.original_start_frame ?? match?.start_frame;
      const end = match?.original_end_frame ?? match?.end_frame;
      if (!validMatch(match)
          || !Number.isInteger(start) || start < 0 || !Number.isInteger(end) || end < start
          || typeof record.key !== 'string' || record.key !== sceneKey(match)
          || typeof record.removedAt !== 'string' || !Number.isFinite(Date.parse(record.removedAt)) || keys.has(record.key)) return false;
      keys.add(record.key);
      return true;
    });
  }

  function exclusionFilter(records) {
    const find = sceneLookup(records.map((record) => record.match));
    return (match) => find(match) === undefined;
  }

  function updatedEntry(previous, matches, recipe, view, now = new Date().toISOString(), statistics) {
    const findOld = sceneLookup(previous.matches);
    const manual = previous.matches.filter((match) => match.manualScore !== undefined);
    if (!manual.every(validManualScore)) throw new Error('仓库人工分数无效');
    const findManual = sceneLookup(manual);
    const retained = new Set();
    const removedMatches = previous.removedMatches || [];
    matches = matches.filter(exclusionFilter(removedMatches)).map((match) => {
      const oldIndex = findOld(match);
      const reviewedAt = oldIndex === undefined ? undefined : previous.matches[oldIndex].reviewedAt;
      match = { ...match };
      const old = previous.matches[oldIndex];
      const frame = match.matched_frame ?? Math.floor(((match.original_start_frame ?? match.start_frame)
        + (match.original_end_frame ?? match.end_frame)) / 2);
      if (match.aesthetic_score == null && Number.isFinite(old?.aesthetic_score) && (old.aesthetic_frame ?? old.matched_frame) === frame) {
        Object.assign(match, { aesthetic_score: old.aesthetic_score, aesthetic_details: old.aesthetic_details,
          aesthetic_frame: frame });
      }
      delete match.reviewedAt;
      if (reviewedAt !== undefined) match.reviewedAt = reviewedAt;
      const index = findManual(match);
      if (index === undefined) return match;
      retained.add(index);
      const stored = manual[index];
      const merged = { ...stored, ...match, manualScore: stored.manualScore, similarity: stored.manualScore.value };
      if (match.aesthetic_score == null) {
        delete merged.aesthetic_score; delete merged.aesthetic_details; delete merged.aesthetic_frame;
      }
      if (!match.eagleItemId && stored.eagleItemId) {
        merged.eagleItemId = stored.eagleItemId; merged.video_path = stored.video_path;
      }
      delete merged.both_hit; delete merged.matched_queries;
      return merged;
    });
    // Deduplicate aliases after promotion; do not join different known IDs.
    const unique = [];
    const exact = new Set();
    const legacy = new Map();
    const identifiedPaths = new Set();
    matches.concat(manual.filter((_, index) => !retained.has(index))).forEach((match) => {
      const key = lookupKey(match); const alias = lookupKey(match, true);
      if (exact.has(key) || (!match.eagleItemId && identifiedPaths.has(alias))) return;
      if (legacy.has(alias)) {
        if (!match.eagleItemId) return;
        const index = legacy.get(alias);
        const previousMatch = unique[index];
        exact.delete(lookupKey(previousMatch));
        unique[index] = previousMatch.manualScore ? { ...match, manualScore: previousMatch.manualScore,
          similarity: previousMatch.manualScore.value } : match;
        if (previousMatch.reviewedAt) unique[index] = { ...unique[index], reviewedAt: previousMatch.reviewedAt };
        exact.add(key); legacy.delete(alias); identifiedPaths.add(alias);
        return;
      }
      exact.add(key);
      if (match.eagleItemId) identifiedPaths.add(alias);
      else legacy.set(alias, unique.length);
      unique.push(match);
    });
    const newKeys = [];
    let addedCount = 0;
    for (const match of unique) {
      if ((!match.manualScore || statistics) && findOld(match) === undefined) {
        addedCount++;
        if (!match.manualScore) newKeys.push(sceneKey(match));
      }
    }
    if (statistics) {
      const findNew = sceneLookup(unique);
      const rawFind = unique.some((match) => match.manualScore) ? sceneLookup(statistics.rawMatches) : null;
      Object.assign(statistics, {
        prevCount: previous.matches.length, nextCount: unique.length, addedCount,
        removedCount: previous.matches.reduce((count, match) => count + Number(findNew(match) === undefined), 0),
        manualCount: rawFind ? unique.reduce((count, match) => count + Number(!!match.manualScore
          && findOld(match) !== undefined && rawFind(match) === undefined), 0) : 0,
      });
      delete statistics.rawMatches;
    }
    matches = unique;
    return { ...previous, recipe: clone(recipe), view: clone(view), matches, removedMatches,
      newKeys, updatedAt: now,
      summary: summarizeMatches(matches, removedMatches.length) };
  }

  function entryChanges(previous, candidate, rawMatches) {
    const before = sceneLookup(previous.matches);
    const after = sceneLookup(candidate.matches);
    const raw = rawMatches ? sceneLookup(rawMatches) : null;
    const added = candidate.matches.filter((match) => before(match) === undefined);
    const removed = previous.matches.filter((match) => after(match) === undefined);
    const manual = raw ? candidate.matches.filter((match) =>
      match.manualScore && before(match) !== undefined && raw(match) === undefined) : [];
    return { added, removed, manual, retained: candidate.matches.length - added.length };
  }

  function open(root, library) {
    const dir = path.join(root, 'warehouse');
    const hash = crypto.createHash('sha256').update(normalize(library)).digest('hex').slice(0, 24);
    const file = path.join(dir, `${hash}.json`);
    const backupsDir = path.join(dir, `${hash}-backups`);
    const revisionClock = path.join(backupsDir, 'revision-clock');
    const assetsDir = path.join(dir, `${hash}-assets`);
    const lockFile = `${file}.lock`;
    const recognizedTrash = new WeakSet();
    const digest = (value) => crypto.createHash('sha256').update(value).digest('hex');
    // 先登记当前清单与全部备份（含无效备份）中出现的资源名，任一备份不可读则放弃本次清理。
    function sweepAssets(currentText, { force = false } = {}) {
      const now = Date.now();
      const key = normalize(assetsDir);
      if (!force && now - (assetSweeps.get(key) || 0) < ASSET_SWEEP_INTERVAL_MS) return { removed: 0, bytes: 0, skipped: true };
      assetSweeps.set(key, now);
      if (!fs.existsSync(assetsDir)) return { removed: 0, bytes: 0 };
      const referenced = new Set(String(currentText).match(ASSET_REF) || []);
      if (fs.existsSync(backupsDir)) {
        for (const name of fs.readdirSync(backupsDir)) {
          const filename = path.join(backupsDir, name);
          try {
            const stat = fs.statSync(filename);
            if (!stat.isFile()) continue;
            let cached = backupRefCache.get(filename);
            if (!cached || cached.size !== stat.size || cached.mtime !== stat.mtimeMs) {
              let refs = null;
              // 迁移遗留的 v1 单文件备份（如 138 MB legacy-v1.json）全量内嵌 matches，不含外部资源引用，只读头部跳过全文件扫描。
              if (stat.size > 1024 * 1024 && !ownedBackup.test(name) && typeof fs.openSync === 'function' && typeof NodeBuffer?.allocUnsafe === 'function') {
                const fd = fs.openSync(filename, 'r');
                try {
                  const head = NodeBuffer.allocUnsafe(512);
                  const n = fs.readSync(fd, head, 0, head.length, 0);
                  if (/^\s*\{\s*"version"\s*:\s*1\b/.test(head.toString('utf8', 0, n))) refs = [];
                } finally { fs.closeSync(fd); }
              }
              if (refs === null) refs = [...new Set(fs.readFileSync(filename, 'utf8').match(ASSET_REF) || [])];
              cached = { size: stat.size, mtime: stat.mtimeMs, refs };
              backupRefCache.set(filename, cached);
            }
            cached.refs.forEach((ref) => referenced.add(ref));
          } catch { return { removed: 0, bytes: 0, aborted: true }; }
        }
      }
      let removed = 0;
      let bytes = 0;
      for (const name of fs.readdirSync(assetsDir)) {
        if (!ASSET_NAME.test(name) || referenced.has(name)) continue;
        const filename = path.join(assetsDir, name);
        try {
          const stat = fs.statSync(filename);
          if (now - stat.mtimeMs < ASSET_SWEEP_GRACE_MS) continue;
          fs.unlinkSync(filename);
          removed += 1;
          bytes += stat.size;
        } catch { /* 被占用或已删除时跳过 */ }
      }
      return { removed, bytes };
    }
    // 复用已存在的资源时刷新修改时间，避免被其他进程的清理当作过期孤儿删除。
    function touchAsset(target) {
      try { const time = new Date(); fs.utimesSync(target, time, time); } catch { /* 只读时保持原样 */ }
    }
    const ownedBackup = /^\d{13}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/;
    function revisionHighWater(data) {
      const revisions = [data.revision, ...data.entries.map((entry) => entry.revision),
        ...data.trash.map((item) => item?.entry?.revision)];
      return revisions.reduce((highest, value) => Number.isSafeInteger(value) && value >= 0
        ? Math.max(highest, value) : highest, 0);
    }
    function reserveRevisions(data, restoredEntries) {
      let highWater = revisionHighWater(data);
      if (fs.existsSync(revisionClock)) {
        const stored = JSON.parse(fs.readFileSync(revisionClock, 'utf8'));
        if (!Number.isSafeInteger(stored) || stored < 0) throw new Error('仓库版本记录已损坏，未覆盖原仓库');
        highWater = Math.max(highWater, stored);
      }
      if (restoredEntries.length) {
        if (highWater >= Number.MAX_SAFE_INTEGER) throw new Error('仓库版本已达到上限，未覆盖原仓库');
        highWater += 1;
        for (const entry of restoredEntries) entry.revision = highWater;
      }
      // Persist the high-water mark before the manifest. A failed commit may
      // leave a harmless gap, but neither a restore nor a corrupt manifest can
      // make a revision held by an old editor valid again.
      fs.mkdirSync(backupsDir, { recursive: true });
      const temporary = `${revisionClock}.${crypto.randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify(highWater), { encoding: 'utf8', flag: 'wx' });
        fs.renameSync(temporary, revisionClock);
      } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary); }
    }
    const retention = (data) => ({
      backupCount: Number.isInteger(data.retention?.backupCount) && data.retention.backupCount >= 1
        ? data.retention.backupCount : 10,
      trashDays: Number.isInteger(data.retention?.trashDays) && data.retention.trashDays >= 0
        ? data.retention.trashDays : 30,
    });
    const assetPath = (ref) => {
      if (!/^[0-9a-f]{64}\.json$/.test(ref || '')) throw new Error('仓库资源引用无效');
      return path.join(assetsDir, ref);
    };
    function decodeAsset(ref, raw) {
      if (`${digest(raw)}.json` !== ref) throw new Error('仓库资源校验失败，原文件已保留');
      return parseAssetRaw(raw);
    }
    async function decodeAssetAsync(ref, raw) {
      if (`${digest(raw)}.json` !== ref) throw new Error('仓库资源校验失败，原文件已保留');
      return parseAssetRawAsync(raw);
    }
    function checkAsset(key, value) {
      const valid = key === 'matches' ? Array.isArray(value) && value.every((match) => validMatch(match))
        : key === 'removedMatches' ? validRemovedMatches(value)
        : key === 'cover' ? value && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(value.dataUrl || '')
          && value.dataUrl.length <= 2 * 1024 * 1024
        : value && typeof value === 'object' && !Array.isArray(value);
      if (!valid) throw new Error('仓库资源内容无效，请从备份恢复');
      return value;
    }
    function lazyAsset(object, key, ref, available) {
      const filename = assetPath(ref);
      if (available ? !available.has(ref) : !fs.existsSync(filename)) throw new Error('仓库资源缺失');
      references.set(object, { ...(references.get(object) || {}), [key]: ref });
      Object.defineProperty(object, key, { enumerable: true, configurable: true,
        get() { const value = checkAsset(key, decodeAsset(ref, fs.readFileSync(filename)));
          Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true });
          return value; },
        set(value) { Object.defineProperty(object, key, { value, enumerable: true, configurable: true, writable: true }); },
      });
    }
    function saveAsset(value, directory = assetsDir) {
      const raw = serializeAsset(value);
      const ref = `${digest(raw)}.json`;
      const target = path.join(directory, ref);
      if (!fs.existsSync(target)) {
        fs.mkdirSync(directory, { recursive: true });
        const temp = `${target}.${crypto.randomUUID()}.tmp`;
        try { fs.writeFileSync(temp, raw, typeof raw === 'string' ? { encoding: 'utf8', flag: 'wx' } : { flag: 'wx' }); fs.renameSync(temp, target); }
        finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
      } else if (`${digest(fs.readFileSync(target))}.json` !== ref) throw new Error('仓库资源校验失败，未覆盖原文件');
      else touchAsset(target);
      return ref;
    }
    function packEntry(entry) {
      const packed = {};
      Object.keys(entry).forEach((key) => {
        const ref = references.get(entry)?.[key];
        // Keep untouched immutable references without loading their contents.
        if (ref && Object.getOwnPropertyDescriptor(entry, key)?.get) packed[`${key}Ref`] = ref;
        else if (key === 'matches' || key === 'removedMatches' || key === 'cover' || key === 'recipe') {
          if (key === 'removedMatches' || key === 'matches') checkAsset(key, entry[key]);
          if (entry[key] != null) packed[`${key}Ref`] = saveAsset(entry[key]);
          else packed[key] = entry[key];
        } else packed[key] = entry[key];
      });
      if (!entry.summary || !Object.getOwnPropertyDescriptor(entry, 'matches')?.get) {
        packed.summary = summarizeMatches(entry.matches, 0);
      }
      packed.summary = { ...packed.summary, removed: Object.getOwnPropertyDescriptor(entry, 'removedMatches')?.get
        && Number.isSafeInteger(entry.summary?.removed) ? entry.summary.removed : (entry.removedMatches || []).length };
      return packed;
    }
    async function hydrateEntry(entry, keys = ['matches', 'recipe', 'cover', 'removedMatches'], target = entry) {
      await Promise.all(keys.map(async (key) => {
        const ref = references.get(entry)?.[key];
        if (!ref || !Object.getOwnPropertyDescriptor(entry, key)?.get) {
          if (target !== entry) target[key] = entry[key];
          return;
        }
        const value = checkAsset(key, await decodeAssetAsync(ref, await fs.promises.readFile(assetPath(ref))));
        Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
      }));
      return target;
    }

    async function readCoverMatchAsync(entry) {
      if (entry?.summary?.coverMatch?.video_path) return entry.summary.coverMatch;
      if (entry?.summary?.matches === 0) return null;
      const ref = references.get(entry)?.matches;
      if (!ref || !Object.getOwnPropertyDescriptor(entry, 'matches')?.get) {
        return coverMatchOf(entry?.matches);
      }
      const filename = assetPath(ref);
      if (coverMatchCache.has(filename)) return coverMatchCache.get(filename);
      if (typeof NodeBuffer?.allocUnsafe === 'function') {
        const handle = await fs.promises.open(filename, 'r');
        let chunk;
        let bytesRead = 0;
        try {
          chunk = NodeBuffer.allocUnsafe(8192);
          ({ bytesRead } = await handle.read(chunk, 0, chunk.length, 0));
        } finally { await handle.close(); }
        const head = chunk.subarray(0, bytesRead);
        const parsed = isGzip(head)
          ? await readFirstGzipArrayElement(filename)
          : parseFirstArrayElement(head.toString('utf8'));
        if (parsed.done) {
          return rememberCoverMatch(filename, parsed.value ? coverMatchOf([parsed.value]) : null);
        }
      }
      const loaded = await hydrateEntry(entry, ['matches'], {});
      return rememberCoverMatch(filename, coverMatchOf(loaded.matches));
    }

    function unpackEntry(entry, available) {
      if (entry && typeof entry === 'object') entry.favorite = entry.favorite === true;
      for (const key of ['matches', 'recipe', 'cover', 'removedMatches']) {
        if (entry?.[`${key}Ref`]) { lazyAsset(entry, key, entry[`${key}Ref`], available); delete entry[`${key}Ref`]; }
      }
      return entry && typeof entry.id === 'string' && typeof entry.name === 'string'
        && (references.get(entry)?.matches || (Array.isArray(entry.matches)
        && entry.matches.every((match) => validMatch(match))))
        && entry.view && typeof entry.view === 'object'
        && (references.get(entry)?.removedMatches || entry.removedMatches == null || validRemovedMatches(entry.removedMatches))
        && (references.get(entry)?.recipe || entry.recipe == null || typeof entry.recipe === 'object');
    }

    function knownTrash(item) {
      return item && typeof item.trashId === 'string' && Number.isFinite(Date.parse(item.deletedAt))
        && item.entry && typeof item.entry.id === 'string' && typeof item.entry.name === 'string'
        && item.entry.view && typeof item.entry.view === 'object'
        && (references.get(item.entry)?.matches || typeof item.entry.matchesRef === 'string'
          || Array.isArray(item.entry.matches));
    }

    function packTrash(item) {
      return recognizedTrash.has(item) ? { ...item, entry: packEntry(item.entry) } : item;
    }

    function validate(data, available) {
      if (![1, 2, 3].includes(data.version) || !Array.isArray(data.entries) || !Array.isArray(data.categories)
          || !Array.isArray(data.imported) || normalize(data.library) !== normalize(library)) {
        throw new Error('仓库格式不支持或已损坏，已保留原文件；可从备份恢复');
      }
      data.trash = Array.isArray(data.trash) ? data.trash : [];
      data.quarantine = Array.isArray(data.quarantine) ? data.quarantine : [];
      const ids = new Set();
      data.entries = data.entries.filter((entry) => {
        const original = entry && typeof entry === 'object' ? { ...entry } : entry;
        try {
          if (!unpackEntry(entry, available) || ids.has(entry.id)) {
            data.quarantine.push({ reason: '主题结构无效或 ID 重复', value: original }); return false;
          }
        } catch { data.quarantine.push({ reason: '主题资源缺失或引用无效', value: original }); return false; }
        ids.add(entry.id);
        return true;
      });
      data.trash = data.trash.map((item) => {
        if (!knownTrash(item)) return item;
        // Decode only recognized records. Keep unknown or broken originals as
        // evidence, without leaving getters that could throw on the next write.
        const original = { ...item, entry: { ...item.entry } };
        try { if (unpackEntry(item.entry, available)) { recognizedTrash.add(item); return item; } }
        catch { /* Preserve the original resource references. */ }
        return original;
      });
      data.categories = data.categories.filter((category) => category && typeof category.id === 'string' && typeof category.name === 'string');
      data.entries.forEach((entry) => {
        if (!references.get(entry)?.removedMatches) {
          entry.summary = { ...entry.summary, removed: (entry.removedMatches || []).length };
        }
        if (!data.categories.some((category) => category.id === entry.categoryId)) {
          if (entry.categoryId) entry.revision = (entry.revision || 0) + 1;
          entry.categoryId = '';
        }
        entry.view = { minDur: 0, sortBy: 'sim', grouped: false, ...entry.view };
        if (!references.get(entry)?.cover && entry.cover && !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(entry.cover.dataUrl || '')) {
          data.quarantine.push({ reason: '封面无效', value: entry.cover }); delete entry.cover;
        }
      });
      return data;
    }

    function read() {
      const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      return parseListing(raw);
    }

    function parseListing(raw, available) {
      let data;
      try { data = raw == null ? { version: 2, library, revision: 0, categories: [], entries: [], imported: [], trash: [], quarantine: [] } : validate(JSON.parse(raw), available); }
      catch { throw new Error('仓库格式不支持或已损坏，已保留原文件；请使用备份恢复'); }
      Object.defineProperty(data, '_fingerprint', { value: raw == null ? null : digest(raw) });
      return data;
    }

    // 直接校验引用，不触发 getter，成功后仍可原样复用资源。
    function verifyEntryAssets(entry) {
      for (const key of ['matches', 'recipe', 'cover', 'removedMatches']) {
        const ref = references.get(entry)?.[key];
        const value = ref ? decodeAsset(ref, fs.readFileSync(assetPath(ref))) : entry[key];
        if (ref || key === 'matches' || value != null) checkAsset(key, value);
      }
    }

    function write(data, { preserveHistory = false, update, restoredEntries = [] } = {}) {
      fs.mkdirSync(dir, { recursive: true });
      const temporary = `${file}.${crypto.randomUUID()}.tmp`;
      let locked = false;
      let committed = false;
      try {
        try { fs.writeFileSync(lockFile, JSON.stringify({ token: crypto.randomUUID(), pid: require('process').pid, createdAt: new Date().toISOString() }), { encoding: 'utf8', flag: 'wx' }); locked = true; }
        catch { throw new Error('仓库正在被其他窗口写入，请稍后重试；异常退出遗留锁请在关闭所有插件窗口后恢复'); }
        const previous = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
        if (update) {
          data = parseListing(previous);
          if (!update(data)) return;
        } else if ((previous == null ? null : digest(previous)) !== data._fingerprint) throw new Error('仓库已被其他操作更新，请重新打开后重试');
        if (previous != null) {
          fs.mkdirSync(backupsDir, { recursive: true });
          fs.writeFileSync(path.join(backupsDir, `${Date.now()}-${crypto.randomUUID()}.json`), previous, { encoding: 'utf8', flag: 'wx' });
          try {
            const version = JSON.parse(previous).version;
            if ([1, 2].includes(version)) {
              const legacyBackup = path.join(backupsDir, `legacy-v${version}.json`);
              if (!fs.existsSync(legacyBackup)) fs.writeFileSync(legacyBackup, previous, { encoding: 'utf8', flag: 'wx' });
            }
          } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        }
        data.version = 3;
        data.revision = (Number(data.revision) || 0) + 1;
        reserveRevisions(data, restoredEntries);
        const policy = retention(data);
        // 0 means keep forever. Unknown/invalid historical trash is never purged.
        if (!preserveHistory && policy.trashDays > 0) data.trash = data.trash.filter((item) => {
          const deleted = Date.parse(item?.deletedAt);
          if (!recognizedTrash.has(item) || !Number.isFinite(deleted)
              || deleted > Date.now() - policy.trashDays * 86400000) return true;
          // Presence alone cannot justify purging a historical record. Check
          // only expired candidates, without consuming or changing lazy getters.
          try {
            verifyEntryAssets(item.entry);
            return false;
          } catch { return true; }
        });
        const packed = { ...data, entries: data.entries.map(packEntry), trash: data.trash.map(packTrash) };
        fs.writeFileSync(temporary, JSON.stringify(packed), { encoding: 'utf8', flag: 'wx' });
        fs.renameSync(temporary, file);
        committed = true;
        // Prune only after a successful commit, and only valid, owned backups.
        // Corrupt/unknown files are evidence and must not be silently deleted.
        try {
          if (!preserveHistory) backups(ownedBackup).filter((item) => item.valid && ownedBackup.test(item.name))
            .slice(policy.backupCount).forEach((item) => fs.unlinkSync(path.join(backupsDir, item.name)));
        } catch { /* Cleanup failure must not report a successfully committed write as failed. */ }
        // 仍在写锁内：清单已提交、备份已淘汰，此时回收不再被任何清单或备份引用的资源。
        try { if (!preserveHistory) sweepAssets(JSON.stringify(packed)); } catch { /* 清理失败不影响已提交的写入 */ }
      } finally {
        try {
          if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
          if (locked && fs.existsSync(lockFile)) fs.unlinkSync(lockFile);
        } catch (error) { if (!committed) throw error; }
      }
    }

    const legacyDir = path.join(root, 'saves');
    const listingWarnings = (data) => data.quarantine.length ? [`${data.quarantine.length} 项损坏内容已隔离，原始内容仍保留`] : [];
    function importLegacy(data, name, raw, warnings) {
      const old = JSON.parse(raw);
      if (!old.library) { warnings.push('有旧存档缺少所属库信息，原文件已保留'); return; }
      if (normalize(old.library) !== normalize(library)) return;
      if (!Array.isArray(old.matches)) throw new Error('结果格式无效');
      data.entries.push({ id: crypto.randomUUID(), name: old.query || '未命名', categoryId: '',
        favorite: false,
        createdAt: old.savedAt || '', updatedAt: old.savedAt || '',
        query: old.query || '', recipe: null, view: { minDur: 0, sortBy: 'sim', grouped: false },
        matches: old.matches, newKeys: [], legacy: true });
      data.imported.push(name);
    }

    function list() {
      const data = read();
      const warnings = listingWarnings(data);
      const before = data.imported.length;
      if (fs.existsSync(legacyDir)) {
        for (const name of fs.readdirSync(legacyDir)) {
          if (!name.endsWith('.json') || data.imported.includes(name)) continue;
          try { importLegacy(data, name, fs.readFileSync(path.join(legacyDir, name), 'utf8'), warnings); }
          catch { warnings.push('有旧存档无法读取，原文件已保留'); }
        }
      }
      if (data.imported.length !== before) write(data);
      const result = { ...data, warnings };
      Object.defineProperty(result, '_fingerprint', { value: data._fingerprint });
      return result;
    }

    async function listAsync() {
      const optional = (request, missing) => request.catch((error) => {
        if (error.code === 'ENOENT') return missing;
        throw error;
      });
      const [raw, legacy] = await Promise.all([
        optional(fs.promises.readFile(file, 'utf8'), null),
        optional(fs.promises.readdir(legacyDir), []),
      ]);
      // 已发布清单引用的资源先于清单落盘，在读取清单后枚举资源。
      const refs = raw == null ? [] : await optional(fs.promises.readdir(assetsDir), []);
      const data = parseListing(raw, new Set(refs));
      const warnings = listingWarnings(data);
      const before = data.imported.length;
      for (const name of legacy) {
        if (!name.endsWith('.json') || data.imported.includes(name)) continue;
        try { importLegacy(data, name, await fs.promises.readFile(path.join(legacyDir, name), 'utf8'), warnings); }
        catch { warnings.push('有旧存档无法读取，原文件已保留'); }
      }
      if (data.imported.length !== before) write(data);
      const result = { ...data, warnings };
      Object.defineProperty(result, '_fingerprint', { value: data._fingerprint });
      return result;
    }

    async function pruneMissingVideos(inventory, shouldApply) {
      const data = read();
      let topics = 0;
      let matches = 0;
      for (const entry of data.entries) {
        if (!shouldApply()) throw new Error('素材库已切换，主题清理未写入');
        if (entry.sourceLibrary && normalize(entry.sourceLibrary) !== normalize(library)) continue;
        await hydrateEntry(entry);
        const count = entry.matches.length;
        if (!reconcileVideoReferences(entry, inventory)) continue;
        entry.revision = (entry.revision || 0) + 1;
        entry.summary = summarizeMatches(entry.matches, (entry.removedMatches || []).length);
        topics += 1;
        matches += count - entry.matches.length;
      }
      if (!shouldApply()) throw new Error('素材库已切换，主题清理未写入');
      if (topics) write(data, { preserveHistory: true });
      return { topics, matches, data };
    }

    // 只读预演：统计全库清理会移除的活动片段，不改写内存数据或磁盘。
    async function previewMissingVideos(inventory) {
      const data = read();
      const missing = (match) => !(match?.eagleItemId
        ? inventory.byId.get(match.eagleItemId) : inventory.byPath.get(normalize(match?.video_path)));
      const affected = [];
      let matches = 0;
      for (const entry of data.entries) {
        if (entry.sourceLibrary && normalize(entry.sourceLibrary) !== normalize(library)) continue;
        const loaded = await hydrateEntry(entry, ['matches'], {});
        const entryMatches = loaded.matches || [];
        const count = entryMatches.filter(missing).length;
        if (!count) continue;
        affected.push({ id: entry.id, name: entry.name, count, total: entryMatches.length });
        matches += count;
      }
      affected.sort((a, b) => b.count - a.count);
      return { topics: affected.length, matches, affected };
    }

    function resolveCategory(data, selection) {
      if (selection && typeof selection === 'object') {
        const name = typeof selection.name === 'string' ? selection.name.trim() : '';
        if (!name || name.length > 60) throw new Error('分类名称须为 1～60 个字符');
        const existing = data.categories.find((category) => category.name === name && !category.parentId);
        if (existing) return existing.id;
        const category = { id: crypto.randomUUID(), name };
        data.categories.push(category);
        return category.id;
      }
      if (selection && !data.categories.some((category) => category.id === selection)) throw new Error('分类不存在');
      return selection || '';
    }

    function add({ name, categoryId, recipe, view, matches, favorite = false }) {
      if (typeof favorite !== 'boolean') throw new Error('星标状态格式无效');
      const data = read();
      const now = new Date().toISOString();
      const entry = { id: crypto.randomUUID(), name: name.trim() || recipe?.query || '未命名',
        categoryId: resolveCategory(data, categoryId), favorite, query: recipe?.query || name, recipe, view, matches,
        createdAt: now, updatedAt: now, newKeys: [] };
      data.entries.push(clone(entry));
      write(data);
      return entry;
    }

    async function copyEntry(id, name, expectedUpdatedAt, expectedRevision, shouldApply = () => true) {
      if (typeof name !== 'string' || !name.trim()) throw new Error('请输入副本名称');
      const data = read();
      const source = data.entries.find((entry) => entry.id === id);
      if (!source) throw new Error('原主题已被删除或资源无效');
      if (source.updatedAt !== expectedUpdatedAt || (source.revision || 0) !== (expectedRevision || 0)) {
        throw new Error('原主题已被其他操作更新，请重新打开后复制');
      }
      await hydrateEntry(source);
      for (const key of ['matches', 'recipe', 'cover', 'removedMatches']) {
        if (source[key] != null) checkAsset(key, source[key]);
      }
      if (!shouldApply()) throw new Error('素材库或当前页面已切换，未创建副本');
      const now = new Date().toISOString();
      const copy = { ...clone(source), id: crypto.randomUUID(), name: name.trim(), revision: 0,
        createdAt: now, metadataUpdatedAt: now };
      data.entries.push(copy);
      write(data);
      return copy;
    }

    function replace(entry, expectedUpdatedAt) {
      const data = read();
      const index = data.entries.findIndex((value) => value.id === entry.id);
      if (index < 0) throw new Error('主题已被删除');
      if (expectedUpdatedAt != null && data.entries[index].updatedAt !== expectedUpdatedAt) {
        throw new Error('主题已被其他操作更新，请重新打开后重试');
      }
      if ((entry.revision || 0) !== (data.entries[index].revision || 0)) throw new Error('主题已被其他操作更新，请重新打开后重试');
      const replacement = { ...entry, categoryId: resolveCategory(data, entry.categoryId), revision: (entry.revision || 0) + 1 };
      data.entries[index] = replacement;
      write(data);
      return replacement;
    }

    function batchSession(pathIds) {
      pathIds = pathIds && typeof pathIds.get === 'function' && typeof pathIds.set === 'function' ? pathIds : new Map();
      const initial = new Map(read().entries.map((entry) => [entry.id, entry]));
      const loadedRecipes = new Map();
      const staged = new Map();
      let directory;
      let compact;
      let compactResults;
      let requestScopes = [];
      let requestScope;
      const prepareResponse = () => {
        if (!directory) directory = fs.mkdtempSync(path.join(dir, '.batch-'));
        return path.join(directory, 'search-response.json');
      };
      const prepareRequest = () => {
        prepareResponse();
        return path.join(directory, 'search-request.json');
      };
      const loadPathIds = () => {
        const filename = prepareRequest();
        for (const [path, id] of JSON.parse(fs.readFileSync(filename, 'utf8'))) pathIds.set(path, id);
        fs.unlinkSync(filename);
      };
      const postRequest = (address, payload, output, timeout, signal) => new Promise((resolve, reject) => {
        const url = new (require('url').URL)(address);
        const protocol = url.protocol === 'https:' ? require('https') : require('http');
        const request = protocol.request(url, { method: 'POST', signal, headers: {
          'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length, 'Accept-Encoding': 'gzip',
        } }, async (response) => {
          try {
            const streams = [response];
            if (response.headers['content-encoding'] === 'gzip') streams.push(require('zlib').createGunzip());
            await require('stream/promises').pipeline(...streams, fs.createWriteStream(output), { signal });
            resolve(response.statusCode);
          } catch (error) { reject(error); }
        });
        const timer = require('timers').setTimeout(() => {
          const error = new Error('请求超时，搜索服务可能仍在计算');
          error.name = 'TimeoutError';
          request.destroy(error);
        }, timeout);
        request.once('error', reject);
        request.once('close', () => require('timers').clearTimeout(timer));
        request.end(payload);
      });
      const requestUpdate = async (address, timeout, signal, transport = postRequest) => {
        const filename = prepareRequest();
        let payload = fs.readFileSync(filename);
        fs.unlinkSync(filename);
        const body = JSON.parse(payload.toString());
        if (body?.image_base64 && typeof body.image_base64 === 'object'
            && typeof body.image_base64.__archiveRecipeImage === 'string') {
          const stored = loadedRecipes.get(body.image_base64.__archiveRecipeImage)?.payload?.image_base64;
          if (typeof stored !== 'string') throw new Error('查询图片数据缺失，请重新更新');
          body.image_base64 = stored;
          payload = require('buffer').Buffer.from(JSON.stringify(body), 'utf8');
        }
        const { scopes, allowed_video_paths: paths } = body;
        requestScopes = (scopes || []).map((paths) => new Set(paths));
        requestScope = paths == null ? null : new Set(paths);
        const output = prepareResponse();
        const status = await transport(address, payload, output, timeout, signal);
        if (status >= 200 && status < 300) return { ok: true, status, data: { archiveResponse: true } };
        let error;
        try { error = JSON.parse(fs.readFileSync(output, 'utf8'))?.error; }
        catch (failure) { if (failure.name !== 'SyntaxError') throw failure; }
        finally { fs.unlinkSync(output); }
        return { ok: false, status, data: { error: typeof error === 'string' ? error : `搜索服务返回 HTTP ${status}` } };
      };
      const readResponse = () => {
        const filename = prepareResponse();
        try {
          const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
          if (!data?.success) throw new Error(data?.error || '更新搜索失败');
          return data;
        } finally {
          if (fs.existsSync(filename)) fs.unlinkSync(filename);
        }
      };
      const setCompact = (tables, scopes) => {
        if (!tables) { compact = null; compactResults = null; return; }
        const { video_paths, source_lances, scenes, frame_offsets } = tables;
        const paths = video_paths.map(normalize);
        const normalizedScopes = (scopes || []).map((scope) => scope == null ? null
          : typeof scope.has === 'function' ? scope : new Set(scope));
        compact = { video_paths, source_lances, scenes, frame_offsets, paths, scopes: normalizedScopes,
          ids: paths.map((path) => pathIds.get(path)), names: video_paths.map((path) => path.split(/[\\/]/).pop()) };
      };
      const setCompactFile = () => {
        const data = readResponse();
        if (!data.compact || !data.results) throw new Error('批量搜索响应格式无效');
        setCompact(data, requestScopes);
        compactResults = data.results;
        return Object.keys(compactResults);
      };
      const assertVersion = (current, expected) => {
        if (!current) throw new Error('主题已被删除');
        if (current.updatedAt !== expected.updatedAt || (current.revision || 0) !== (expected.revision || 0)) {
          throw new Error('主题已被其他操作更新，请重新打开后重试');
        }
      };
      const loadRecipe = async ({ id, updatedAt, revision }) => {
        const entry = initial.get(id);
        assertVersion(entry, { id, updatedAt, revision });
        const hydrated = await hydrateEntry(entry, ['recipe'], {});
        const recipe = hydrated.recipe || null;
        if (!recipe) return null;
        loadedRecipes.set(id, recipe);
        if (!recipe.payload?.composition && typeof recipe.payload?.image_base64 === 'string'
            && recipe.payload.image_base64.length > 8192) {
          return { ...recipe, payload: { ...recipe.payload, image_base64: { __archiveRecipeImage: id } } };
        }
        return recipe;
      };
      const review = async ({ id, updatedAt, revision }, recipe, rawMatches) => {
        const entry = initial.get(id);
        const expected = { id, updatedAt, revision };
        assertVersion(entry, expected);
        const needsRecipe = recipe == null || !!recipe?.payload?.image_base64?.__archiveRecipeImage;
        const previous = await hydrateEntry(entry, needsRecipe ? ['matches', 'removedMatches', 'recipe'] : ['matches', 'removedMatches'],
          { view: entry.view });
        if (needsRecipe) recipe = loadedRecipes.get(id) || previous.recipe;
        previous.matches = previous.matches.map((match) => {
          if (match.eagleItemId) return match;
          const eagleItemId = pathIds.get(normalize(match.video_path));
          return eagleItemId ? { ...match, eagleItemId } : match;
        });
        const stats = { rawMatches };
        const updated = updatedEntry(previous, rawMatches, recipe, entry.view, undefined, stats);
        if (!stats.addedCount && !stats.removedCount) return stats;
        if (!directory) directory = fs.mkdtempSync(path.join(dir, '.batch-'));
        const refs = {};
        for (const key of ['matches', 'recipe', 'removedMatches']) {
          refs[key] = saveAsset(checkAsset(key, updated[key]), directory);
        }
        staged.set(id, { expected, refs, query: recipe.query, updatedAt: updated.updatedAt,
          newKeys: updated.newKeys, summary: updated.summary });
        return stats;
      };
      const reviewCompact = (entry, recipe, result, scopeIndex) => {
        if (typeof result === 'string') {
          const id = result;
          result = compactResults[id];
          delete compactResults[id];
        }
        const { video_paths, source_lances, scenes, frame_offsets, paths, scopes, ids, names } = compact;
        const scope = scopes[scopeIndex];
        const query = result.query_plan?.queries?.[0];
        const matches = [];
        for (const [sceneIndex, similarity, matched_frame, provenance] of result.hits) {
          const [video, original_start_frame, original_end_frame, fps, lance, duration_seconds, duration_display,
            start, end, start_frame, end_frame, duration_frames] = scenes[sceneIndex];
          if (!ids[video] || (scope && !scope.has(paths[video]))) continue;
          const matched_queries = provenance || [{ id: query.id, text: query.text, lang: query.lang,
            source: query.source, reason: query.reason ?? '', similarity }];
          matches.push({ video_path: video_paths[video], video_name: names[video], eagleItemId: ids[video],
            fps, source_lance: source_lances[lance], start, end, duration_seconds, duration_display,
            duration_frames, start_frame, end_frame,
            ...(frame_offsets ? { original_start_frame, original_end_frame } : {}),
            similarity, matched_frame, matched_queries, query_count: matched_queries.length });
        }
        return review(entry, recipe, matches);
      };
      const reviewFile = (entry, recipe) => {
        const data = readResponse();
        if (!Array.isArray(data.matches)) throw new Error('更新搜索响应缺少片段');
        return review(entry, recipe, data.matches.flatMap((match) => {
          const path = normalize(match.video_path);
          const id = pathIds.get(path);
          if (!id || (requestScope && !requestScope.has(path)) || (match.eagleItemId && match.eagleItemId !== id)) return [];
          return [{ ...match, eagleItemId: id }];
        }));
      };
      const countNewMatches = async (expected, matches) => {
        const entry = initial.get(expected.id);
        assertVersion(entry, expected);
        const previous = await hydrateEntry(entry, ['matches', 'removedMatches'], {});
        const known = sceneLookup([...previous.matches, ...(previous.removedMatches || []).map((record) => record.match)]);
        const hits = matches.filter((match) => known(match) === undefined);
        return { hits: hits.length, videos: new Set(hits.map((match) => match.eagleItemId)).size };
      };
      const replaceBatch = (ids) => {
        const succeeded = [];
        const failed = [];
        const ready = [];
        const published = new Set();
        for (const id of new Set(ids)) {
          const item = staged.get(id);
          try {
            if (!item) throw new Error('主题缺少已计算的更新结果');
            fs.mkdirSync(assetsDir, { recursive: true });
            for (const ref of Object.values(item.refs)) {
              if (published.has(ref)) continue;
              const target = assetPath(ref);
              try { fs.linkSync(path.join(directory, ref), target); }
              catch (error) {
                if (error.code !== 'EEXIST') throw error;
                if (`${digest(fs.readFileSync(target))}.json` !== ref) throw new Error('仓库资源校验失败，未覆盖原文件');
                touchAsset(target);
              }
              published.add(ref);
            }
            ready.push(item);
          } catch (error) { failed.push({ id, message: error.message }); }
        }
        if (ready.length) {
          write(null, { preserveHistory: true, update(data) {
            const indices = new Map(data.entries.map((entry, index) => [entry.id, index]));
            for (const item of ready) {
              const { id } = item.expected;
              const index = indices.get(id);
              const current = data.entries[index];
              try { assertVersion(current, item.expected); }
              catch (error) { failed.push({ id, message: error.message }); continue; }
              for (const [key, ref] of Object.entries(item.refs)) lazyAsset(current, key, ref);
              Object.assign(current, { query: item.query, legacy: false, updatedAt: item.updatedAt,
                newKeys: item.newKeys, summary: item.summary, revision: (current.revision || 0) + 1 });
              succeeded.push({ id, count: item.summary.matches, newCount: item.newKeys.length });
            }
            return succeeded.length > 0;
          } });
        }
        return { succeeded, failed };
      };
      const close = () => { if (directory) fs.rmSync(directory, { recursive: true, force: true }); };
      return { prepareRequest, loadPathIds, loadRecipe, requestUpdate, setCompact, setCompactFile, review, reviewCompact, reviewFile, countNewMatches, replaceBatch, close };
    }

    function editMatches(id, keys, expectedUpdatedAt, expectedRevision, restoring) {
      if (!Array.isArray(keys) || keys.some((key) => typeof key !== 'string')) throw new Error('片段选择格式无效');
      const data = read();
      const entry = data.entries.find((value) => value.id === id);
      if (!entry) throw new Error('主题已被删除或资源无效');
      if ((expectedUpdatedAt != null && entry.updatedAt !== expectedUpdatedAt)
          || (entry.revision || 0) !== (expectedRevision || 0)) {
        throw new Error('主题已被其他操作更新，请重新打开后重试');
      }
      const selected = new Set(keys);
      const removed = entry.removedMatches || [];
      const changed = [];
      if (restoring) {
        const live = new Set(entry.matches.map(sceneKey));
        const matches = entry.matches.slice();
        entry.removedMatches = removed.filter((record) => {
          if (!selected.has(record.key)) return true;
          changed.push(record.key);
          const key = sceneKey(record.match);
          if (!live.has(key)) { matches.push(clone(record.match)); live.add(key); }
          return false;
        });
        entry.matches = matches;
      } else {
        const excluded = new Set(removed.map((record) => record.key));
        const records = removed.slice();
        const removedAt = new Date().toISOString();
        entry.matches = entry.matches.filter((match) => {
          const key = sceneKey(match);
          if (!selected.has(key)) return true;
          if (!excluded.has(key)) {
            records.push({ key, match: clone(match), removedAt });
            excluded.add(key); changed.push(key);
          }
          return false;
        });
        entry.removedMatches = records;
      }
      if (!changed.length) return { entry: clone(entry), keys: [] };
      const live = new Set(entry.matches.map(sceneKey));
      entry.newKeys = (entry.newKeys || []).filter((key) => live.has(key));
      entry.summary = summarizeMatches(entry.matches, entry.removedMatches.length);
      entry.revision = (entry.revision || 0) + 1;
      // Resolve and validate all resources before committing, so a broken
      // recipe/cover cannot make the returned snapshot fail after a write.
      const result = clone(entry);
      write(data);
      return { entry: result, keys: changed };
    }

    const removeMatches = (id, keys, expectedUpdatedAt, expectedRevision) => editMatches(id, keys, expectedUpdatedAt, expectedRevision, false);
    const restoreMatches = (id, keys, expectedUpdatedAt, expectedRevision) => editMatches(id, keys, expectedUpdatedAt, expectedRevision, true);

    function setFavorite(id, favorite, expectedUpdatedAt, expectedRevision) {
      if (typeof favorite !== 'boolean') throw new Error('星标状态格式无效');
      const data = read();
      const entry = data.entries.find((value) => value.id === id);
      if (!entry) throw new Error('主题已被删除或资源无效');
      if ((expectedUpdatedAt != null && entry.updatedAt !== expectedUpdatedAt)
          || (entry.revision || 0) !== (expectedRevision || 0)) {
        throw new Error('主题已被其他操作更新，请重新打开后重试');
      }
      if (entry.favorite !== favorite) {
        entry.favorite = favorite;
        entry.revision = (entry.revision || 0) + 1;
        write(data);
      }
      return { id: entry.id, favorite: entry.favorite, updatedAt: entry.updatedAt, revision: entry.revision || 0 };
    }

    function setReviewed(id, keys, reviewed, expectedUpdatedAt, expectedRevision) {
      if (typeof reviewed !== 'boolean' || !Array.isArray(keys)
          || keys.some((key) => typeof key !== 'string')) throw new Error('审阅状态格式无效');
      const data = read();
      const entry = data.entries.find((value) => value.id === id);
      if (!entry) throw new Error('主题已被删除或资源无效');
      if ((expectedUpdatedAt != null && entry.updatedAt !== expectedUpdatedAt)
          || (entry.revision || 0) !== (expectedRevision || 0)) {
        throw new Error('主题已被其他操作更新，请重新打开后重试');
      }
      const selected = new Set(keys);
      const matches = entry.matches;
      if ([...selected].some((key) => !matches.some((match) => sceneKey(match) === key))) {
        throw new Error('片段已不在当前主题，请重新打开主题');
      }
      const reviewedAt = new Date().toISOString();
      let changed = false;
      entry.matches = matches.map((match) => {
        if (!selected.has(sceneKey(match)) || !!match.reviewedAt === reviewed) return match;
        const next = { ...match };
        if (reviewed) next.reviewedAt = reviewedAt;
        else delete next.reviewedAt;
        changed = true;
        return next;
      });
      if (!changed) return { entry: clone(entry) };
      entry.revision = (entry.revision || 0) + 1;
      const result = clone(entry);
      write(data);
      return { entry: result };
    }

    function addMatches(id, additions, expectedUpdatedAt, expectedRevision, { markReviewed = false } = {}) {
      if (typeof markReviewed !== 'boolean') throw new Error('审阅状态格式无效');
      if (!Array.isArray(additions) || additions.some((addition) => !addition
          || !validMatch(addition.match, true)
          || (addition.keepExisting !== undefined && typeof addition.keepExisting !== 'boolean')
          || (!addition.keepExisting && (typeof addition.score !== 'number'
            || !Number.isFinite(addition.score) || addition.score < 0
            || !['custom', 'top'].includes(addition.scoreMode))))) throw new Error('人工添加片段或分数格式无效');
      // Snapshot/validate the whole input before reading or writing the target.
      const incoming = clone(additions);
      if (incoming.some((addition) => !validMatch(addition.match, true))) throw new Error('人工添加片段格式无效');
      const data = read();
      const entry = data.entries.find((value) => value.id === id);
      if (!entry) throw new Error('主题已被删除或资源无效');
      if ((expectedUpdatedAt != null && entry.updatedAt !== expectedUpdatedAt)
          || (entry.revision || 0) !== (expectedRevision || 0)) {
        throw new Error('主题已被其他操作更新，请重新打开后重试');
      }
      const originalMatches = entry.matches;
      const matches = originalMatches.slice();
      const findMatch = sceneLookup(matches);
      const removed = entry.removedMatches || [];
      const originalNewKeys = entry.newKeys || [];
      const fieldState = (key) => !Object.prototype.hasOwnProperty.call(entry, key) ? 'absent'
        : entry[key] === null ? 'null' : 'array';
      const removedState = fieldState('removedMatches');
      const newKeysState = fieldState('newKeys');
      const findRemoved = sceneLookup(removed.map((record) => record.match));
      const cleared = new Set();
      const changed = new Set();
      const added = new Set(); const rescored = new Set();
      const kept = new Set();
      const scoredAt = new Date().toISOString();
      for (const addition of incoming) {
        const index = findMatch(addition.match);
        const prior = index === undefined ? null : matches[index];
        if (prior && addition.keepExisting) { kept.add(index); continue; }
        if (typeof addition.score !== 'number' || !Number.isFinite(addition.score) || addition.score < 0
            || !['custom', 'top'].includes(addition.scoreMode)) throw new Error('请为新增或重新加入的片段填写有效分数');
        const match = { ...addition.match,
          manualScore: { value: addition.score, mode: addition.scoreMode, scoredAt }, similarity: addition.score };
        if (!match.eagleItemId && prior?.eagleItemId) {
          match.eagleItemId = prior.eagleItemId; match.video_path = prior.video_path;
        }
        delete match.both_hit; delete match.matched_queries;
        const removedIndex = findRemoved(match);
        // Review state belongs to the target, never to a different source topic.
        delete match.reviewedAt;
        const reviewedAt = prior?.reviewedAt ?? (removedIndex === undefined ? undefined : removed[removedIndex].match.reviewedAt);
        if (markReviewed) match.reviewedAt = scoredAt;
        else if (reviewedAt !== undefined) match.reviewedAt = reviewedAt;
        if (removedIndex !== undefined) cleared.add(removedIndex);
        if (index === undefined) { added.add(matches.length); matches.push(match); }
        else { if (!added.has(index)) rescored.add(index); matches[index] = match; }
        const changedIndex = index === undefined ? matches.length - 1 : index;
        findMatch.set(changedIndex, match); changed.add(changedIndex);
      }
      if (!changed.size) return { entry: clone(entry), keys: [], added: 0, rescored: 0, restored: 0, kept: kept.size,
        undoToken: null, undoBytes: 0 };
      entry.matches = matches;
      entry.removedMatches = removed.filter((_, index) => !cleared.has(index));
      const automaticKeys = new Set(matches.filter((match) => !match.manualScore).map(sceneKey));
      entry.newKeys = (entry.newKeys || []).filter((key) => automaticKeys.has(key));
      const transaction = {
        file: normalize(path.resolve(file)), library: normalize(library), id,
        matches: [...changed].map((index) => ({ index,
          before: index < originalMatches.length ? clone(originalMatches[index]) : null,
          after: digest(JSON.stringify(matches[index])) })),
        removed: removed.flatMap((record, index) => cleared.has(index) ? [{ index, record: clone(record) }] : []),
        newKeys: originalNewKeys.flatMap((key, index) => !automaticKeys.has(key) ? [{ index, key }] : []),
        removedState, newKeysState,
        afterRemoved: digest(JSON.stringify(entry.removedMatches)), afterNewKeys: digest(JSON.stringify(entry.newKeys)),
      };
      const undoToken = Object.freeze({});
      // Count nested scene metadata too, but do not retain recipe/cover or whole
      // result arrays. The undo manager enforces its byte budget using this estimate.
      const undoBytes = retainedBytes(transaction) + 512;
      entry.summary = summarizeMatches(matches, entry.removedMatches.length);
      entry.revision = (entry.revision || 0) + 1;
      // Hydrate recipe/cover too before commit; callers never receive a failed
      // operation after the manifest has already been successfully replaced.
      const result = clone(entry);
      checkAsset('matches', result.matches); checkAsset('removedMatches', result.removedMatches);
      write(data);
      undoTransactions.set(undoToken, transaction);
      return { entry: result, keys: [...changed].map((index) => sceneKey(matches[index])),
        added: added.size, rescored: rescored.size, restored: cleared.size, kept: kept.size, undoToken, undoBytes };
    }

    function undoMatches(id, token, expectedUpdatedAt, expectedRevision) {
      const transaction = token && typeof token === 'object' ? undoTransactions.get(token) : null;
      if (!transaction || transaction.id !== id || transaction.library !== normalize(library)
          || transaction.file !== normalize(path.resolve(file))) throw new Error('撤销记录无效、已使用或不属于当前主题');
      const data = read();
      const entry = data.entries.find((value) => value.id === id);
      if (!entry) throw new Error('主题已被删除或资源无效');
      if ((expectedUpdatedAt != null && entry.updatedAt !== expectedUpdatedAt)
          || (entry.revision || 0) !== (expectedRevision || 0)) {
        throw new Error('主题已被其他操作更新，请重新打开后重试');
      }
      const matches = entry.matches;
      const removed = entry.removedMatches || [];
      const newKeys = entry.newKeys || [];
      if (transaction.matches.some((record) => !matches[record.index]
        || digest(JSON.stringify(matches[record.index])) !== record.after)
        || digest(JSON.stringify(removed)) !== transaction.afterRemoved
        || digest(JSON.stringify(newKeys)) !== transaction.afterNewKeys) {
        throw new Error('片段已变化，不能应用这条撤销记录');
      }
      const replacements = new Map(transaction.matches.map((record) => [record.index, record.before]));
      entry.matches = matches.flatMap((match, index) => !replacements.has(index) ? [match]
        : replacements.get(index) == null ? [] : [clone(replacements.get(index))]);
      const restoredRemoved = removed.slice();
      transaction.removed.forEach(({ index, record }) => restoredRemoved.splice(index, 0, clone(record)));
      const restoredKeys = newKeys.slice();
      transaction.newKeys.forEach(({ index, key }) => restoredKeys.splice(index, 0, key));
      const restoreField = (key, state, value) => {
        if (state === 'absent') delete entry[key];
        else entry[key] = state === 'null' ? null : value;
      };
      restoreField('removedMatches', transaction.removedState, restoredRemoved);
      restoreField('newKeys', transaction.newKeysState, restoredKeys);
      entry.summary = summarizeMatches(entry.matches, restoredRemoved.length);
      entry.revision = (entry.revision || 0) + 1;
      // Hydrate/check all required resources before the commit. Failure keeps
      // both the current manifest and the token available for an explicit retry.
      const result = clone(entry);
      checkAsset('matches', result.matches); checkAsset('removedMatches', result.removedMatches || []);
      const keys = transaction.matches.map((record) => record.before ? sceneKey(record.before) : sceneKey(matches[record.index]));
      write(data);
      undoTransactions.delete(token);
      return { entry: result, keys };
    }

    function remove(id) {
      const data = read();
      const entry = data.entries.find((entry) => entry.id === id);
      if (entry) {
        const item = { entry, deletedAt: new Date().toISOString(), trashId: crypto.randomUUID() };
        recognizedTrash.add(item); data.trash.push(item);
      }
      data.entries = data.entries.filter((entry) => entry.id !== id);
      write(data);
    }

    function removeEntries(requests) {
      if (!Array.isArray(requests)) throw new Error('删除请求格式无效');
      const data = read();
      const entries = new Map(data.entries.map((entry) => [entry.id, entry]));
      const seen = new Set();
      const deleted = new Set();
      const results = requests.map((request) => {
        const id = request?.id;
        const entry = entries.get(id);
        if (seen.has(id)) return { id, ok: false, code: 'duplicate', error: '主题请求重复' };
        seen.add(id);
        if (!entry) return { id, ok: false, code: 'missing', error: '主题已不存在' };
        if (entry.updatedAt !== request.updatedAt || (entry.revision || 0) !== (request.revision || 0)) {
          return { id, ok: false, code: 'conflict', error: '主题已被修改，请重新打开仓库后重试' };
        }
        const item = { entry, deletedAt: new Date().toISOString(), trashId: crypto.randomUUID() };
        recognizedTrash.add(item);
        data.trash.push(item);
        deleted.add(id);
        return { id, ok: true };
      });
      if (deleted.size) {
        data.entries = data.entries.filter((entry) => !deleted.has(entry.id));
        write(data);
      }
      return { results };
    }

    function setCover(id, cover, expectedUpdatedAt, expectedRevision) {
      const data = read();
      const entry = data.entries.find((value) => value.id === id);
      if (!entry) throw new Error('主题已被删除');
      if ((expectedUpdatedAt != null && entry.updatedAt !== expectedUpdatedAt)
          || (expectedRevision != null && (entry.revision || 0) !== expectedRevision)) {
        throw new Error('主题结果已更新，请重新打开后设置封面');
      }
      if (cover != null) {
        if (!/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(cover.dataUrl || '')
            || cover.dataUrl.length > 2 * 1024 * 1024
            || !Number.isInteger(cover.frame) || cover.frame < 0) {
          throw new Error('封面数据无效，原封面未改变');
        }
        entry.cover = clone(cover);
      } else delete entry.cover;
      // 封面调整不改变“搜索结果最近更新”的时间，也不覆盖其他主题信息。
      entry.revision = (entry.revision || 0) + 1;
      write(data);
      return clone(entry);
    }

    function category(action, id, name = '', parentId) {
      const data = read();
      const found = data.categories.find((c) => c.id === id);
      if (!['add', 'rename', 'remove'].includes(action)) throw new Error('分类操作无效');
      if (action !== 'add' && !found) throw new Error('分类已不存在');
      if (action !== 'remove') {
        name = name.trim();
        if (!name || name.length > 60) throw new Error('分类名称须为 1～60 个字符');
        parentId = parentId === undefined ? found?.parentId || '' : parentId;
        const tree = categoryTree(data.categories);
        if (parentId && !tree.byId.has(parentId)) throw new Error('上级分类已不存在');
        if (action === 'rename' && tree.byId.get(id).ids.has(parentId)) throw new Error('不能移到自身或子分类中');
        if (data.categories.some((c) => c.name === name && (c.parentId || '') === parentId && c.id !== id)) {
          throw new Error('同一文件夹下的分类名称已存在');
        }
      }
      if (action === 'add') data.categories.push({ id: crypto.randomUUID(), name, parentId });
      else if (action === 'rename') {
        const affected = categoryTree(data.categories).byId.get(id).ids;
        found.name = name; found.parentId = parentId;
        data.entries.forEach((entry) => { if (affected.has(entry.categoryId)) entry.revision = (entry.revision || 0) + 1; });
      } else if (action === 'remove') {
        // 只删除当前文件夹；子文件夹提升一级，主题继续遵循原有未分类语义。
        const siblings = data.categories.filter((c) => (c.parentId || '') === (found.parentId || '') && c.id !== id);
        const children = data.categories.filter((c) => c.parentId === id);
        if (children.some((child) => siblings.some((sibling) => sibling.name === child.name))) {
          throw new Error('子分类提升后有同名文件夹，请先重命名或调整上级');
        }
        const affected = categoryTree(data.categories).byId.get(id).ids;
        children.forEach((child) => { child.parentId = found.parentId || ''; });
        data.categories = data.categories.filter((c) => c.id !== id);
        data.entries.forEach((entry) => {
          if (affected.has(entry.categoryId)) entry.revision = (entry.revision || 0) + 1;
          if (entry.categoryId === id) entry.categoryId = '';
        });
      }
      write(data);
    }

    function setCategories(requests, categoryId) {
      if (!Array.isArray(requests)) throw new Error('分类请求格式无效');
      const data = read();
      categoryId = resolveCategory(data, categoryId);
      const seen = new Set();
      const entries = new Map(data.entries.map((entry) => [entry.id, entry]));
      const results = requests.map((request) => {
        const id = request?.id;
        const entry = entries.get(id);
        let error;
        let code;
        if (!entry) { error = '主题已不存在'; code = 'missing'; }
        else if (seen.has(id)) { error = '主题请求重复'; code = 'duplicate'; }
        else if (entry.updatedAt !== request.updatedAt || (entry.revision || 0) !== (request.revision || 0)) {
          error = '主题已被修改，请刷新后重试'; code = 'conflict';
        }
        seen.add(id);
        if (error) return { id, ok: false, error, code };
        entry.categoryId = categoryId || '';
        entry.revision = (entry.revision || 0) + 1;
        return { id, ok: true, revision: entry.revision, categoryId: entry.categoryId };
      });
      // A commit error throws for the whole batch; no success is returned until
      // the new manifest has replaced the old one.
      if (results.some((result) => result.ok)) write(data);
      return { results };
    }

    function setCategory(entryId, categoryId, expectedUpdatedAt, expectedRevision) {
      // Compatibility for existing three-argument callers. New batch callers
      // always carry the revision from their selection snapshot.
      const entry = read().entries.find((item) => item.id === entryId);
      if (!entry) throw new Error('主题已不存在');
      const request = { id: entryId, updatedAt: expectedUpdatedAt,
        revision: expectedRevision ?? (entry.revision || 0) };
      const result = setCategories([request], categoryId).results[0];
      if (!result.ok) throw new Error(result.error);
      return { id: entryId, name: entry.name, categoryId: result.categoryId, updatedAt: entry.updatedAt, revision: result.revision };
    }

    function restore(trashId) {
      const data = read();
      const index = data.trash.findIndex((item) => item.trashId === trashId);
      if (index < 0) throw new Error('回收站主题已不存在');
      if (!recognizedTrash.has(data.trash[index])) throw new Error('回收站主题格式或资源无效，原始内容已保留');
      const entry = data.trash[index].entry;
      verifyEntryAssets(entry);
      if (data.entries.some((item) => item.id === entry.id)) { entry.id = crypto.randomUUID(); entry.name += '（恢复副本）'; }
      if (entry.categoryId && !data.categories.some((category) => category.id === entry.categoryId)) entry.categoryId = '';
      data.entries.push(entry);
      data.trash.splice(index, 1);
      write(data, { restoredEntries: [entry] });
      return entry;
    }

    // nameFilter：只解析名称匹配的备份。淘汰旧备份时只需要自有备份，避免每次保存都完整解析迁移遗留的大型备份。
    function backups(nameFilter = null) {
      if (!fs.existsSync(backupsDir)) return [];
      return fs.readdirSync(backupsDir).filter((name) => /^[\w-]+\.json$/.test(name) && (!nameFilter || nameFilter.test(name)))
        .sort().reverse().map((name) => {
        try {
          const filename = path.join(backupsDir, name);
          const stat = fs.statSync(filename);
          const cached = backupCache.get(filename);
          if (cached && cached.size === stat.size && cached.mtime === stat.mtimeMs
              && cached.result.valid && cached.resources.every((resource) => fs.existsSync(resource))) return cached.result;
          const parsed = JSON.parse(fs.readFileSync(filename, 'utf8'));
          const expected = parsed.entries?.length;
          const data = validate(parsed);
          const result = { name, valid: data.entries.length === expected
            && data.trash.every((item) => !knownTrash(item) || recognizedTrash.has(item)), count: data.entries.length };
          const resources = [...data.entries, ...data.trash.filter((item) => recognizedTrash.has(item)).map((item) => item.entry)]
            .flatMap((entry) => Object.values(references.get(entry) || {}).map(assetPath));
          backupCache.set(filename, { size: stat.size, mtime: stat.mtimeMs, result, resources });
          return result;
        }
        catch { return { name, valid: false, count: 0 }; }
      });
    }

    function entryBackup(name, id) {
      if (!/^[\w-]+\.json$/.test(name)) throw new Error('历史版本名称无效');
      const source = JSON.parse(fs.readFileSync(path.join(backupsDir, name), 'utf8'));
      if (![1, 2, 3].includes(source.version) || normalize(source.library) !== normalize(library)
          || !Array.isArray(source.entries) || !Array.isArray(source.categories)) throw new Error('历史版本格式或素材库不匹配');
      const entries = source.entries.filter((entry) => entry?.id === id);
      if (entries.length !== 1) throw new Error('历史版本中主题缺失或 ID 重复');
      const revision = entries[0].revision;
      const fingerprint = digest(JSON.stringify({ entry: entries[0], categories: source.categories }));
      const data = validate({ version: source.version, library: source.library, entries,
        categories: source.categories, imported: [], trash: [], quarantine: [] });
      if (data.entries.length !== 1 || data.quarantine.length) throw new Error('主题历史版本已损坏');
      return { entry: data.entries[0], fingerprint, revision };
    }

    function entryHistory(id) {
      if (!fs.existsSync(backupsDir)) return [];
      const seen = new Set();
      const history = [];
      for (const name of fs.readdirSync(backupsDir).filter((value) => /^[\w-]+\.json$/.test(value)).sort().reverse()) {
        try {
          const { entry, fingerprint, revision } = entryBackup(name, id);
          const key = Number.isSafeInteger(revision) ? `revision:${revision}` : fingerprint;
          if (seen.has(key)) continue;
          seen.add(key);
          history.push({ name, title: entry.name, revision: entry.revision, summary: entry.summary,
            savedAt: /^\d{13}-/.test(name) ? new Date(Number(name.slice(0, 13))).toISOString() : '',
            updatedAt: entry.updatedAt });
        } catch { /* Unreadable snapshots remain on disk and in whole-library recovery. */ }
      }
      return history;
    }

    async function readEntryBackup(name, id) {
      const snapshot = entryBackup(name, id);
      await hydrateEntry(snapshot.entry);
      for (const key of ['matches', 'recipe', 'cover', 'removedMatches']) {
        if (snapshot.entry[key] != null) checkAsset(key, snapshot.entry[key]);
      }
      return { entry: clone(snapshot.entry), fingerprint: snapshot.fingerprint };
    }

    async function restoreEntryBackup(name, id, expectedUpdatedAt, expectedRevision, expectedFingerprint, shouldApply = () => true) {
      const snapshot = await readEntryBackup(name, id);
      if (expectedFingerprint && snapshot.fingerprint !== expectedFingerprint) throw new Error('历史版本已变化，请重新打开预览');
      if (!shouldApply()) throw new Error('素材库或当前页面已切换，请重新打开历史版本');
      const data = read();
      const index = data.entries.findIndex((entry) => entry.id === id);
      if (index < 0) throw new Error('主题已不存在');
      const current = data.entries[index];
      if (current.updatedAt !== expectedUpdatedAt || current.revision !== expectedRevision) {
        throw new Error('主题已被其他操作更新，请重新打开后重试');
      }
      const entry = snapshot.entry;
      if (!data.categories.some((category) => category.id === entry.categoryId)) entry.categoryId = '';
      // Older stores may predate revision-clock. Keep the replaced revision in
      // the high-water calculation before allocating a fresh one under the lock.
      entry.revision = Math.max(Number.isSafeInteger(entry.revision) ? entry.revision : 0,
        Number.isSafeInteger(current.revision) ? current.revision : 0);
      data.entries[index] = entry;
      write(data, { restoredEntries: [entry] });
      return clone(entry);
    }

    function recoverLock() {
      if (!fs.existsSync(lockFile)) return false;
      const raw = fs.readFileSync(lockFile, 'utf8');
      let owner;
      try { owner = JSON.parse(raw); } catch { throw new Error('旧锁缺少进程信息；请关闭 Eagle 后手工保留备份并移走 .lock 文件'); }
      if (!Number.isInteger(owner.pid) || owner.pid <= 0) throw new Error('旧锁缺少进程信息；请关闭 Eagle 后手工保留备份并移走 .lock 文件');
      try { require('process').kill(owner.pid, 0); throw new Error('持锁进程仍在运行，请先关闭相关插件后重试'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
      if (fs.readFileSync(lockFile, 'utf8') !== raw) throw new Error('锁已变化，请重试');
      fs.unlinkSync(lockFile); return true;
    }

    function setRetention(backupCount, trashDays) {
      if (!Number.isInteger(backupCount) || backupCount < 1 || backupCount > 100
          || !Number.isInteger(trashDays) || trashDays < 0 || trashDays > 3650) {
        throw new Error('备份份数须为 1～100；回收站天数须为 0～3650（0 为永久保留）');
      }
      const data = read();
      data.retention = { backupCount, trashDays };
      write(data);
    }

    function restoreBackup(name) {
      if (!backups().some((item) => item.name === name && item.valid)) throw new Error('备份不存在或已损坏');
      // Resolve and verify every resource before replacing anything. A lightweight
      // backup listing can establish presence, but is not a checksum verification.
      const source = JSON.parse(fs.readFileSync(path.join(backupsDir, name), 'utf8'));
      const expected = source.entries?.length;
      const data = validate(clone(validate(source)));
      if (data.entries.length !== expected || data.trash.some((item) => knownTrash(item) && !recognizedTrash.has(item))) {
        throw new Error('备份含损坏主题或缺失资源，未替换当前仓库');
      }
      const raw = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
      Object.defineProperty(data, '_fingerprint', { value: raw == null ? null : digest(raw) });
      const restoredEntries = [...data.entries, ...data.trash.filter((item) => recognizedTrash.has(item)).map((item) => item.entry)];
      write(data, { restoredEntries });
    }

    function exportBundle() {
      const data = read();
      const payload = JSON.stringify(data);
      return JSON.stringify({ format: 'eagle-warehouse', version: 1, library, checksum: digest(payload), payload });
    }

    function importBundle(text, { allowLibraryMove = false, expectedFingerprint } = {}) {
      const bundle = JSON.parse(text);
      if (bundle.format !== 'eagle-warehouse' || bundle.version !== 1 || typeof bundle.payload !== 'string'
          || digest(bundle.payload) !== bundle.checksum) throw new Error('仓库包格式或校验和错误');
      const payload = JSON.parse(bundle.payload);
      if (normalize(payload.library) !== normalize(library) && allowLibraryMove) {
        const previousLibrary = payload.library;
        payload.library = library;
        // A moved library's file paths cannot be safely guessed. Preserve the
        // snapshot, disable replay until the user supplies current conditions.
        for (const entry of [...(payload.entries || []), ...(payload.trash || []).filter(knownTrash).map((item) => item.entry)]) {
          entry.sourceLibrary = previousLibrary;
          entry.previousRecipe = entry.recipe;
          entry.recipe = null;
          entry.legacy = true;
        }
      }
      const incoming = validate(payload);
      const data = read();
      if (expectedFingerprint !== undefined && data._fingerprint !== expectedFingerprint) {
        throw new Error('仓库已在后台处理期间被其他操作更新，请检查后重新导入');
      }
      const added = [];
      const activeIds = new Set(data.entries.map((item) => item.id));
      incoming.categories.forEach((category) => { if (!data.categories.some((item) => item.id === category.id)) data.categories.push(category); });
      for (const entry of incoming.entries) {
        if (activeIds.has(entry.id)) continue;
        activeIds.add(entry.id);
        data.entries.push(entry);
        added.push(entry);
      }
      incoming.trash.forEach((item) => {
        if (!item?.trashId || !data.trash.some((current) => current?.trashId === item.trashId)) data.trash.push(item);
      });
      incoming.quarantine.forEach((item) => {
        if (!data.quarantine.some((current) => JSON.stringify(current) === JSON.stringify(item))) data.quarantine.push(item);
      });
      // 已有仓库可能曾经删除过同 ID 主题，旧编辑器不能覆盖重新导入的版本。
      write(data, { restoredEntries: data._fingerprint != null || fs.existsSync(revisionClock) ? added : [] });
      return added.length;
    }

    function startArchiveWorker(workerData) {
      const filename = path.join(root, 'js', 'archiveWorker.js');
      if (!fs.existsSync(filename)) throw new Error('当前安装缺少仓库后台处理程序，请更新插件后重试');
      const runtime = require('process');
      if (runtime.versions?.electron) {
        // Eagle's renderer (Electron 22.3.7) exposes worker_threads, but its V8
        // platform cannot create Workers. Start the same executable in standalone
        // Node mode with JSON IPC: Node 16's `advanced` IPC calls v8.serialize()
        // which shrinks >64 KiB backing stores via Reallocate, corrupting V8
        // Sandbox placeholders on Windows and crashing ArrayBufferSweeper (487).
        const child = require('child_process').fork(filename, [], {
          execPath: runtime.execPath, execArgv: [], windowsHide: true, serialization: 'json',
          env: { ...runtime.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        const postMessage = (message) => child.send(message, (error) => { if (error) child.emit('error', error); });
        postMessage(workerData);
        return { postMessage, on: child.on.bind(child), once: child.once.bind(child),
          terminate: async () => child.kill() };
      }
      let Worker;
      try { ({ Worker } = require('worker_threads')); }
      catch { throw new Error('当前环境不支持仓库后台处理，请升级 Eagle 后重试'); }
      return new Worker(filename, { workerData });
    }

    function membershipIndex() {
      const data = read();
      const signatureOf = (entries) => JSON.stringify(entries.map((entry) => [entry.id, entry.name, entry.revision, entry.updatedAt]));
      const signature = signatureOf(data.entries);
      const topics = [];
      const byId = new Map();
      const pathToIds = new Map();
      const legacyByPath = new Map();
      const pathHashCache = new Map();
      const hashPath = (normPath) => {
        let cached = pathHashCache.get(normPath);
        if (cached === undefined) {
          cached = crypto.createHash('sha256').update(normPath).digest('base64').slice(0, 22);
          pathHashCache.set(normPath, cached);
        }
        return cached;
      };
      const addScene = (map, key, start, end, topicIdx) => {
        let list = map.get(key);
        if (!list) { map.set(key, [start, end, topicIdx]); return; }
        for (let i = 0; i < list.length; i += 3) {
          if (list[i] !== start || list[i + 1] !== end) continue;
          const existing = list[i + 2];
          if (typeof existing === 'number') {
            if (existing !== topicIdx) list[i + 2] = [existing, topicIdx];
          } else if (!existing.includes(topicIdx)) existing.push(topicIdx);
          return;
        }
        list.push(start, end, topicIdx);
      };
      for (const entry of data.entries) {
        const topicIdx = topics.length;
        topics.push({ id: entry.id, name: entry.name });
        const ref = references.get(entry)?.matches;
        const matches = ref && Object.getOwnPropertyDescriptor(entry, 'matches')?.get
          ? checkAsset('matches', decodeAsset(ref, fs.readFileSync(assetPath(ref))))
          : (entry.matches || []);
        for (const match of matches) {
          const start = match.original_start_frame ?? match.start_frame;
          const end = match.original_end_frame ?? match.end_frame;
          const hashed = hashPath(normalize(match.video_path));
          if (match.eagleItemId) {
            addScene(byId, match.eagleItemId, start, end, topicIdx);
            const existing = pathToIds.get(hashed);
            if (existing === undefined) pathToIds.set(hashed, match.eagleItemId);
            else if (typeof existing === 'string') {
              if (existing !== match.eagleItemId) pathToIds.set(hashed, [existing, match.eagleItemId]);
            } else if (!existing.includes(match.eagleItemId)) existing.push(match.eagleItemId);
          } else {
            addScene(legacyByPath, hashed, start, end, topicIdx);
          }
        }
      }
      const latest = read();
      if (signatureOf(latest.entries) !== signature) throw new Error('主题在读取期间发生变化，请刷新后重试');
      const flatten = (map) => {
        const out = [];
        for (const [key, value] of map) out.push(key, value);
        return out;
      };
      return {
        signature,
        topics,
        byId: flatten(byId),
        pathToIds: flatten(pathToIds),
        legacyByPath: flatten(legacyByPath),
        warnings: listingWarnings(latest),
      };
    }

    function runArchiveWorker(action, text, options = {}) {
      return new Promise((resolve, reject) => {
        let worker;
        let timer;
        let settled = false;
        const timers = require('timers');
        const signal = options.signal;
        const onAbort = () => {
          finish(Object.assign(new Error('主题归属读取已被新的刷新取代'), { name: 'AbortError' }));
          worker?.terminate().catch(() => {});
        };
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          if (timer) timers.clearTimeout(timer);
          signal?.removeEventListener?.('abort', onAbort);
          if (error) reject(error); else resolve(value);
        };
        const interrupted = (reason) => {
          const error = new Error(action === 'import'
            ? `${reason}，写入结果尚未知；请检查仓库后再决定是否重试`
            : `${reason}，请重试`);
          error.code = 'WORKER_INTERRUPTED';
          return error;
        };
        try {
          if (signal?.aborted) { onAbort(); return; }
          const timeoutMs = options.timeoutMs ?? 120000;
          if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error('后台操作超时设置无效');
          const expectedFingerprint = action === 'import' ? read()._fingerprint : undefined;
          worker = startArchiveWorker({ root, library, action, text,
            options: { allowLibraryMove: options.allowLibraryMove === true, expectedFingerprint } });
          signal?.addEventListener?.('abort', onAbort, { once: true });
          worker.once('message', (message) => {
            const validValue = action === 'export' ? typeof message?.value === 'string' && message.value.length > 0
              : action === 'import' ? Number.isSafeInteger(message?.value) && message.value >= 0
              : action === 'membership' ? message?.value && typeof message.value === 'object'
                && typeof message.value.signature === 'string' && Array.isArray(message.value.topics)
              : Array.isArray(message?.value);
            if (message?.ok === true && validValue) finish(null, message.value);
            else if (message?.ok === false && typeof message.error === 'string') finish(new Error(message.error));
            else {
              finish(interrupted('后台处理返回无效结果'));
              worker.terminate().catch(() => {});
            }
          });
          worker.once('error', () => finish(interrupted('仓库后台程序异常退出')));
          worker.once('exit', () => finish(interrupted('仓库后台程序未返回结果')));
          timer = timers.setTimeout(() => {
            finish(interrupted('仓库后台处理超时'));
            // A terminated import may have reached the atomic commit. Do not
            // claim rollback; retain any lock/temp evidence for manual recovery.
            worker.terminate().catch(() => {});
          }, timeoutMs);
        } catch (error) { finish(error); }
      });
    }

    const exportBundleAsync = (options) => runArchiveWorker('export', undefined, options);
    const importBundleAsync = (text, options) => runArchiveWorker('import', text, options);

    const backupsAsync = () => runArchiveWorker('backups');
    const entryHistoryAsync = (id) => runArchiveWorker('history', id);
    const membershipIndexAsync = (options) => runArchiveWorker('membership', undefined, options);

    function createBatch(pathMap) {
      const worker = startArchiveWorker({ root, library, action: 'batch' });
      let pending;
      let failure;
      const reject = (error) => {
        failure = error;
        pending?.reject(error);
        pending = null;
      };
      worker.on('message', (message) => {
        if (!pending) {
          if (!message.ok) reject(new Error(message.error));
          return;
        }
        const request = pending;
        pending = null;
        if (message.ok) request.resolve(message.value);
        else request.reject(Object.assign(new Error(message.error), { name: message.name || 'Error' }));
      });
      worker.on('error', reject);
      worker.on('exit', () => reject(new Error('仓库后台程序已退出，请检查写入结果')));
      const send = (action, ...args) => new Promise((resolve, rejectRequest) => {
        if (failure) { rejectRequest(failure); return; }
        if (pending) { rejectRequest(new Error('仓库后台操作正在进行')); return; }
        pending = { resolve, reject: rejectRequest };
        try { worker.postMessage({ action, args }); }
        catch (error) { pending = null; rejectRequest(error); }
      });
      const version = ({ id, updatedAt, revision }) => ({ id, updatedAt, revision });
      // Avoid handing large request bodies or path tables to the renderer's
      // native IPC/string encoder as a single allocation.
      function* jsonParts(value) {
        if (Array.isArray(value)) {
          yield '[';
          for (const [index, part] of value.entries()) {
            if (index) yield ',';
            yield* jsonParts(part);
          }
          yield ']';
        } else if (value && typeof value === 'object') {
          yield '{';
          let first = true;
          for (const [key, part] of Object.entries(value)) {
            if (part === undefined) continue;
            yield (first ? '' : ',') + JSON.stringify(key) + ':';
            yield* jsonParts(part);
            first = false;
          }
          yield '}';
        } else yield JSON.stringify(value) ?? 'null';
      }
      const writeRequest = async (data) => {
        const file = await fs.promises.open(await send('prepareRequest'), 'w');
        const write = async (value) => {
          const result = await file.write(value, null, 'utf8');
          if (result.bytesWritten !== require('buffer').Buffer.byteLength(value)) throw new Error('仓库临时请求写入不完整');
        };
        try {
          let buffer = '';
          for (const part of jsonParts(data)) {
            for (let start = 0; start < part.length;) {
              let end = Math.min(start + 16384, part.length);
              if (end < part.length && /[\uD800-\uDBFF]/.test(part[end - 1])) end--;
              buffer += part.slice(start, end);
              start = end;
              if (buffer.length >= 16384) {
                await write(buffer);
                buffer = '';
              }
            }
          }
          if (buffer) await write(buffer);
        } finally { await file.close(); }
      };
      const initialize = async () => {
        await writeRequest(Array.from(pathMap, ([path, item]) => [path, item.id]));
        await send('loadPathIds');
      };
      const request = async (url, body, timeout, signal) => {
        if (signal?.aborted) throw Object.assign(new Error('已取消更新'), { name: 'AbortError' });
        await writeRequest(body);
        if (signal?.aborted) throw Object.assign(new Error('已取消更新'), { name: 'AbortError' });
        const cancel = () => worker.postMessage({ action: 'cancelRequest' });
        signal?.addEventListener('abort', cancel, { once: true });
        try { return await send('requestUpdate', url, timeout); }
        finally { signal?.removeEventListener('abort', cancel); }
      };
      return {
        initialize, request,
        loadRecipe: (entry) => send('loadRecipe', version(entry)),
        setCompact: (tables, scopes) => send('setCompact', tables,
          (scopes || []).map((scope) => scope == null ? null : Array.from(scope))),
        setCompactFile: () => send('setCompactFile'),
        review: (entry, recipe, matches) => send('review', version(entry), recipe, matches),
        reviewCompact: (entry, recipe, result, scopeIndex) => send('reviewCompact', version(entry), recipe, result, scopeIndex),
        reviewFile: (entry, recipe) => send('reviewFile', version(entry), recipe),
        countNewMatches: (entry, matches) => send('countNewMatches', version(entry), matches),
        replaceBatch: (ids) => send('replaceBatch', ids), close: () => send('close'),
      };
    }

    return { list, listAsync, backupsAsync, entryHistoryAsync, membershipIndex, membershipIndexAsync, add, copyEntry, replace, batchSession, createBatch, remove, removeEntries, pruneMissingVideos, previewMissingVideos, removeMatches, restoreMatches, addMatches, undoMatches, setReviewed, setFavorite, category, setCategory, setCategories, setCover, restore, backups, restoreBackup, entryHistory, readEntryBackup, restoreEntryBackup, exportBundle, importBundle, exportBundleAsync, importBundleAsync, setRetention, hydrateEntry, readCoverMatchAsync, recoverLock };
  }
  return { open, sceneKey, sceneLookup, updatedEntry, entryChanges, categoryTree, reconcileVideoReferences };
})();

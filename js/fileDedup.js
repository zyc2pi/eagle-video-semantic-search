/* 文件内容指纹按版本缓存，所有媒体读取均异步。 */
const FileDedup = (() => {
  const FILE_FINGERPRINT_SAMPLE_BYTES = 64 * 1024;
  const FILE_FINGERPRINT_CACHE_MAX = 8000;
  const FINGERPRINT_CONCURRENCY = 8;
  const REMUX_SIZE_MIN_DIFF = 64 * 1024;
  const REMUX_SIZE_RATIO = 0.05;
  const fileFingerprintCache = new Map(); // 每个路径保留文件版本、采样指纹、媒体区间及完整校验值。

  async function runWithConcurrency(items, limit, worker, isCurrent) {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (cursor < items.length && isCurrent()) {
        const index = cursor;
        cursor += 1;
        await worker(items[index]);
      }
    });
    await Promise.all(workers);
  }

  function nodeModulesForFingerprint() {
    if (typeof require !== 'function') return null;
    try {
      const fs = require('fs');
      const crypto = require('crypto');
      if (!fs?.promises?.open || typeof crypto?.createHash !== 'function') {
        return null;
      }
      return { fs, crypto };
    } catch {
      return null;
    }
  }

  async function findMp4MdatRange(fd, fileSize) {
    if (fileSize < 16) return null;
    const header = Buffer.allocUnsafe(16);
    let pos = 0;
    let best = null;
    let seenIsoBox = false;
    for (let step = 0; step < 64 && pos + 8 <= fileSize; step += 1) {
      const { bytesRead: read } = await fd.read(header, 0, Math.min(16, fileSize - pos), pos);
      if (read < 8) return null;
      let boxSize = header.readUInt32BE(0);
      const boxType = header.toString('ascii', 4, 8);
      if (step === 0 && !['ftyp', 'moov', 'mdat', 'free', 'wide', 'skip'].includes(boxType)) return null;
      if (boxType === 'ftyp' || boxType === 'moov') seenIsoBox = true;
      let headerLen = 8;
      if (boxSize === 1) {
        if (read < 16) break;
        const bigSize = Number(header.readBigUInt64BE(8));
        if (!Number.isSafeInteger(bigSize)) break;
        boxSize = bigSize;
        headerLen = 16;
      } else if (boxSize === 0) {
        boxSize = fileSize - pos;
      }
      if (boxSize < headerLen || pos + boxSize > fileSize) return null;
      if (boxType === 'mdat') {
        const payloadLen = boxSize - headerLen;
        // 多个媒体数据块不能仅凭最大块判同；这种文件改为比较完整文件。
        if (best) return null;
        if (payloadLen > 0) {
          best = { start: pos + headerLen, length: payloadLen };
        }
      }
      pos += boxSize;
    }
    return pos === fileSize && seenIsoBox && best ? best : null;
  }

  async function hashSample(fd, hash, start, length) {
    const chunk = FILE_FINGERPRINT_SAMPLE_BYTES;
    if (length <= chunk * 4) {
      const buf = Buffer.allocUnsafe(Math.min(length, 1024 * 1024));
      let offset = 0;
      while (offset < length) {
        const { bytesRead: read } = await fd.read(buf, 0, Math.min(buf.length, length - offset), start + offset);
        if (read <= 0) throw new Error('文件在校验期间发生变化');
        hash.update(buf.subarray(0, read));
        offset += read;
      }
      return;
    }
    const positions = [start, start + Math.floor((length - chunk) / 2), start + length - chunk];
    const buf = Buffer.allocUnsafe(chunk);
    for (const pos of positions) {
      let offset = 0;
      while (offset < chunk) {
        const { bytesRead: read } = await fd.read(buf, offset, chunk - offset, pos + offset);
        if (read <= 0) throw new Error('文件在校验期间发生变化');
        offset += read;
      }
      hash.update(buf.subarray(0, offset));
    }
  }

  async function fileContentFingerprint(videoPath, modules) {
    const { fs, crypto } = modules;
    const key = Bridge.normalizePath(videoPath);
    let stat;
    try {
      stat = await fs.promises.stat(videoPath);
    } catch {
      fileFingerprintCache.delete(key);
      return null;
    }
    if (!stat || !stat.isFile()) return null;
    const cached = fileFingerprintCache.get(key);
    if (cached && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      fileFingerprintCache.delete(key);
      fileFingerprintCache.set(key, cached);
      return cached;
    }
    let fd = null;
    try {
      fd = await fs.promises.open(videoPath, 'r');
      // MP4/MOV 重封装或二次导出常只改 moov 时间戳，直接对 mdat 媒体流取指纹。
      const mdat = await findMp4MdatRange(fd, stat.size);
      const kind = mdat ? 'mdat' : 'file';
      const rangeStart = mdat ? mdat.start : 0;
      const rangeLength = mdat ? mdat.length : stat.size;
      const hash = crypto.createHash('sha256');
      hash.update(`${kind}:${rangeLength}:`);
      await hashSample(fd, hash, rangeStart, rangeLength);
      const after = await fd.stat();
      if (after.mtimeMs !== stat.mtimeMs || after.size !== stat.size) return null;
      const digest = `${kind}:${rangeLength}:${hash.digest('hex')}`;
      fileFingerprintCache.delete(key);
      const entry = { size: stat.size, mtimeMs: stat.mtimeMs, sample: digest, start: rangeStart, length: rangeLength,
        full: rangeLength <= FILE_FINGERPRINT_SAMPLE_BYTES * 4 ? digest : null };
      fileFingerprintCache.set(key, entry);
      while (fileFingerprintCache.size > FILE_FINGERPRINT_CACHE_MAX) {
        fileFingerprintCache.delete(fileFingerprintCache.keys().next().value);
      }
      return entry;
    } catch {
      return null;
    } finally {
      if (fd !== null) {
        try { await fd.close(); } catch { /* ignore */ }
      }
    }
  }

  async function resolveFileSize(fs, videoPath) {
    try {
      const stat = await fs.promises.stat(videoPath);
      return stat?.isFile() ? stat.size : null;
    } catch {
      return null;
    }
  }

  async function duplicateFileCandidates(matches, isCurrent, modules) {
    const bySize = new Map();
    const byMedia = new Map();
    const rawPaths = new Map();
    const fileSizes = new Map();
    const candidates = new Set();
    for (const match of matches) {
      if (!isCurrent()) return [];
      const pathKey = Bridge.normalizePath(match.video_path);
      if (match.file_copy_candidate) candidates.add(pathKey);
      if (!pathKey || rawPaths.has(pathKey)) continue;
      rawPaths.set(pathKey, match.video_path);
      const item = Bridge.itemForPath(match.video_path);
      const size = Number.isFinite(item?.size) && item.size >= 0 ? item.size : await resolveFileSize(modules.fs, match.video_path);
      fileSizes.set(pathKey, size);
      if (size !== null) {
        let group = bySize.get(size);
        if (!group) { group = new Set(); bySize.set(size, group); }
        group.add(pathKey);
      }
      const dur = Number(item?.duration);
      const w = Number(item?.width);
      const h = Number(item?.height);
      if (Number.isFinite(dur) && dur > 0 && Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
        const mediaKey = `${Math.round(dur * 20)}:${w}x${h}`;
        let group = byMedia.get(mediaKey);
        if (!group) { group = new Set(); byMedia.set(mediaKey, group); }
        group.add(pathKey);
      }
    }
    for (const group of bySize.values()) {
      if (group.size >= 2) group.forEach((key) => candidates.add(key));
    }
    for (const group of byMedia.values()) {
      if (group.size < 2) continue;
      // 仅重封装（修改 moov 头/时间戳）的同一视频文件总大小差异有限；先按大小邻近剪枝，避免同分辨率同时长的无关视频全部读盘。
      const known = [];
      const unknown = [];
      for (const key of group) {
        const size = fileSizes.get(key);
        if (size === null || size === undefined) unknown.push(key);
        else known.push({ key, size });
      }
      if (unknown.length) {
        group.forEach((key) => candidates.add(key));
        continue;
      }
      known.sort((a, b) => a.size - b.size);
      for (let i = 1; i < known.length; i += 1) {
        const prev = known[i - 1], curr = known[i];
        const tolerance = Math.max(REMUX_SIZE_MIN_DIFF, prev.size * REMUX_SIZE_RATIO);
        if (curr.size - prev.size <= tolerance) {
          candidates.add(prev.key);
          candidates.add(curr.key);
        }
      }
    }
    const samples = new Map();
    await runWithConcurrency([...candidates], FINGERPRINT_CONCURRENCY, async (pathKey) => {
      const file = rawPaths.get(pathKey);
      if (!file || !isCurrent()) return;
      const fp = await fileContentFingerprint(file, modules);
      if (!fp || !isCurrent()) return;
      if (!samples.has(fp.sample)) samples.set(fp.sample, []);
      samples.get(fp.sample).push({ pathKey, file, fp });
    }, isCurrent);
    if (!isCurrent()) return [];
    return [...samples.values()].filter((group) => group.length > 1).flat();
  }

  // 搜索和打开主题时异步分块确认采样相同的候选。普通不同文件只读样本。
  async function prepareFileHashes(matches, isCurrent) {
    const modules = nodeModulesForFingerprint();
    const hashes = new Map();
    if (!modules) return hashes;
    const candidates = await duplicateFileCandidates(matches, isCurrent, modules);
    await runWithConcurrency(candidates, FINGERPRINT_CONCURRENCY, async ({ pathKey, file, fp }) => {
      if (!isCurrent()) return;
      if (fp.full) { hashes.set(pathKey, fp.sample + ':' + fp.full); return; }
      try {
        const hash = modules.crypto.createHash('sha256');
        const stream = modules.fs.createReadStream(file, { start: fp.start, end: fp.start + fp.length - 1 });
        let bytes = 0;
        for await (const chunk of stream) {
          if (!isCurrent()) { stream.destroy(); return; }
          hash.update(chunk);
          bytes += chunk.length;
        }
        const stat = await modules.fs.promises.stat(file);
        if (bytes === fp.length && stat.size === fp.size && stat.mtimeMs === fp.mtimeMs) {
          fp.full = hash.digest('hex');
          hashes.set(pathKey, fp.sample + ':' + fp.full);
        }
      } catch { /* 离线或发生变化时保留候选。 */ }
    }, isCurrent);
    return hashes;
  }
  return { prepareFileHashes };
})();

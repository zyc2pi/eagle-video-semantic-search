/* 对已解码的小图提取配色、显著区域和空间边缘。缺缓存时不请求抽帧。 */
const ShotTools = (() => {
  const $ = (id) => document.getElementById(id);
  const images = new WeakMap();
  let active = null,
    operation = 0,
    running = false,
    stopMotion = false;
  let displayedDataset = null;
  let colorPicker;
  const actions = (id, fn) =>
    $(id).addEventListener('click', () =>
      Promise.resolve()
        .then(fn)
        .catch((e) => Dom.toast(e.message, true))
    );
  const scene = (m) => ({
    video_path: m.video_path,
    start_frame: m.original_start_frame ?? m.start_frame,
    end_frame: m.original_end_frame ?? m.end_frame,
  });
  const width = 48,
    height = 32;
  let sampleContext = null;
  const linear = Array.from({ length: 256 }, (_, i) =>
    i / 255 <= 0.04045 ? i / 3294.6 : ((i / 255 + 0.055) / 1.055) ** 2.4
  );
  function lab(rgb) {
    const [r, g, b] = rgb.map((v) => linear[Math.round(v)]);
    const f = (x) => (x > 0.008856 ? Math.cbrt(x) : 7.787 * x + 16 / 116);
    const x = f((0.412456 * r + 0.357576 * g + 0.180438 * b) / 0.95047),
      y = f(0.212673 * r + 0.715152 * g + 0.072175 * b);
    const z = f((0.019334 * r + 0.119192 * g + 0.950304 * b) / 1.08883);
    return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
  }
  const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
  function describe(media) {
    if (!sampleContext) {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      sampleContext = canvas.getContext('2d', { willReadFrequently: true });
      sampleContext.globalCompositeOperation = 'copy';
    }
    sampleContext.drawImage(media, 0, 0, width, height);
    let pixels;
    try {
      pixels = sampleContext.getImageData(0, 0, width, height).data;
    } catch (error) {
      // 一个跨域画面不能让后续所有本地缩略图都无法读取。
      sampleContext = null;
      throw error;
    }
    const bins = new Map(),
      gray = [],
      border = new Map(),
      keys = [];
    for (let i = 0; i < pixels.length; i += 4) {
      const r = pixels[i],
        g = pixels[i + 1],
        b = pixels[i + 2];
      const key = (r >> 5) * 64 + (g >> 5) * 8 + (b >> 5);
      let bin = bins.get(key);
      if (!bin) {
        bin = { sum: [0, 0, 0], n: 0 };
        bins.set(key, bin);
      }
      bin.sum[0] += r;
      bin.sum[1] += g;
      bin.sum[2] += b;
      bin.n++;
      const x = (i / 4) % width,
        y = Math.floor(i / 4 / width);
      if (x < 3 || x >= width - 3 || y < 2 || y >= height - 2) border.set(key, (border.get(key) || 0) + 1);
      keys.push(key);
      gray.push(0.299 * r + 0.587 * g + 0.114 * b);
    }
    const colors = [];
    for (const bin of [...bins.values()].sort((a, b) => b.n - a.n)) {
      const rgb = bin.sum.map((v) => Math.round(v / bin.n)),
        value = lab(rgb);
      const near = colors.find((c) => distance(c.lab, value) < 17);
      if (near) near.n += bin.n;
      else colors.push({ rgb, lab: value, n: bin.n });
    }
    colors.sort((a, b) => b.n - a.n);
    const palette = colors.slice(0, 7);
    // 给画面中的饱和点缀色留一个位置，权重仍按实际面积。
    const accent = colors.find((c) => c.n >= 8 && Math.hypot(c.lab[1], c.lab[2]) > 35);
    if (accent && !palette.includes(accent)) palette[palette.length - 1] = accent;
    const grid = new Float32Array(8 * 6 * 3);
    for (let y = 1; y < height - 1; y++)
      for (let x = 1; x < width - 1; x++) {
        const i = y * width + x,
          k = keys[i],
          cell = 3 * (Math.floor((y * 6) / height) * 8 + Math.floor((x * 8) / width));
        const foreground = Math.max(0.05, 1 - Math.min(1, ((border.get(k) || 0) * 4) / bins.get(k).n));
        grid[cell] += foreground;
        grid[cell + 1] += (foreground * Math.abs(gray[i - 1] - gray[i + 1])) / 50;
        grid[cell + 2] += (foreground * Math.abs(gray[i - width] - gray[i + width])) / 50;
      }
    const norm = Math.hypot(...grid) || 1;
    return { palette, grid: grid.map((v) => v / norm) };
  }
  async function decoded(src) {
    if (!src) return null;
    const img = new Image();
    img.src = src;
    await img.decode();
    return describe(img);
  }
  function cachedFrames(m, catalog) {
    const start = m.original_start_frame ?? m.start_frame, end = m.original_end_frame ?? m.end_frame;
    const frames = new Set([Search.thumbFrame(m)]);
    if (Number.isInteger(m.matched_frame) && m.matched_frame >= start && m.matched_frame <= end) frames.add(m.matched_frame);
    const known = catalog?.get(Bridge.normalizePath(m.video_path)) || [];
    let lo = 0, hi = known.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (known[mid] < start) lo = mid + 1;
      else hi = mid;
    }
    if (known[lo] <= end) frames.add(known[lo]);
    frames.add(start);
    return [...frames].filter(f => Number.isInteger(f) && f >= 0);
  }
  async function cached(m, catalog) {
    if (images.has(m)) return images.get(m);
    const frames = cachedFrames(m, catalog);
    for (const f of frames) {
      let src = await ThumbLoader.peek(Api.previewUrl(m.video_path, f));
      if (!src && typeof require === 'function') {
        const fs = require('fs'),
          path = require('path');
        if (typeof Buffer !== 'undefined' && Config.get().projectRoot && fs.promises?.readFile) {
          const file =
            require('crypto')
              .createHash('md5')
              .update(m.video_path + '_' + f)
              .digest('hex') + '.jpg';
          try {
            const buf = await fs.promises.readFile(
              path.join(Config.get().projectRoot, 'temp', 'previews', file)
            );
            src = 'data:image/jpeg;base64,' + buf.toString('base64');
          } catch (e) {
            if (e.code !== 'ENOENT') console.warn('读取已有预览图失败', e.message);
          }
        }
      }
      if (!src) continue;
      const d = await decoded(src).catch(() => null);
      if (d) {
        d.frame = f;
        images.set(m, d);
        return d;
      }
    }
    return null;
  }
  const hex = (rgb) => '#' + rgb.map((v) => v.toString(16).padStart(2, '0')).join('');
  function swatches(box, d) {
    box.replaceChildren(
      ...d.palette.map((c) => {
        const color = hex(c.rgb),
          btn = document.createElement('button');
        btn.className = 'shot-swatch';
        btn.style.backgroundColor = color;
        btn.title = '按 ' + color + ' 重排';
        btn.setAttribute('aria-label', btn.title);
        btn.onclick = (e) => {
          e.stopPropagation();
          colorPicker.setColor(color);
          colorSearch(c.lab, false).catch((e) => Dom.toast(e.message, true));
        };
        return btn;
      })
    );
  }
  function cacheThumbnail(img, m) {
    const ready = () => {
      if (!img.naturalWidth) return;
      const existing = images.get(m);
      const frame = Search.thumbFrame(m);
      const d = existing?.frame === frame ? existing : describe(img);
      d.frame = frame;
      images.set(m, d);
    };
    if (img.complete && img.naturalWidth) ready();
    else img.addEventListener('load', ready, { once: true });
  }
  function colorScore(palette, target, strict) {
    if (target[0]?.lab) {
      const cost = (a, b) =>
        a.reduce(
          (sum, c) =>
            sum +
            c.n *
              Math.min(...b.map((t) => distance(c.lab, t.lab) + (24 * Math.abs(c.n - t.n)) / (width * height))),
          0
        ) / a.reduce((sum, c) => sum + c.n, 0);
      return 100 - (cost(palette, target) + cost(target, palette)) / 2;
    }
    const near = Math.min(...palette.map((c) => distance(c.lab, target)));
    if (strict && near > 32) return null;
    return (
      palette.reduce((s, c) => s + c.n * Math.exp(-((distance(c.lab, target) / 22) ** 2)), 0) / (width * height)
    );
  }
  async function scores(matches, fn, valid) {
    const out = new Map();
    const catalog = ThumbDiskCache.frameCatalog();
    for (let i = 0; i < matches.length && valid(); i += 8) {
      await Promise.all(
        matches.slice(i, i + 8).map(async (m) => {
          const d = await cached(m, catalog);
          if (!d) return;
          const score = fn(d, m);
          if (score != null) out.set(ArchiveStore.sceneKey(m), score);
        })
      );
    }
    return out;
  }
  function order(indices, data) {
    if (displayedDataset !== data) {
      displayedDataset = data;
      if (active?.data !== data) {
        active = null;
        if ($('motion-kind')) {
          $('motion-kind').value = '';
          $('motion-power').value = '';
        }
      }
    }
    $('color-menu')?.classList.toggle('has-color', active?.data === data && !!active.color);
    if (data[indices[0]]?.inspiration_rank && Search.getView().sortBy === 'sim' && active?.data !== data)
      return indices.sort((a, b) => data[a].inspiration_rank - data[b].inspiration_rank);
    if (active?.data === data) {
      const ranks = [active.motion, active.color].filter(Boolean);
      const keys = new Map(indices.map((i) => [i, ArchiveStore.sceneKey(data[i])]));
      return indices
        .filter((i) => ranks.every((r) => r.has(keys.get(i))))
        .sort((a, b) => {
          for (const r of ranks) {
            const diff = r.get(keys.get(b)) - r.get(keys.get(a));
            if (diff) return diff;
          }
          return 0;
        });
    }
    if (data.some((m) => Number.isFinite(m.composition_rank)) && Search.getView().sortBy === 'sim')
      return indices.sort(
        (a, b) => (data[a].composition_rank ?? Infinity) - (data[b].composition_rank ?? Infinity)
      );
    return indices;
  }
  function selectedColor() {
    return lab(
      $('scene-color')
        .value.slice(1)
        .match(/../g)
        .map((v) => parseInt(v, 16))
    );
  }
  async function inspirationScores(matches, references, mode, valid) {
    for (const m of references) {
      if (!valid()) break;
      const ref = await cached(m, ThumbDiskCache.frameCatalog());
      if (!ref) continue;
      const folders = new Set(Bridge.itemForPath(m.video_path)?.folders || []);
      return scores(
        matches,
        (d, other) => {
          if (Bridge.normalizePath(other.video_path) === Bridge.normalizePath(m.video_path)) return null;
          if (mode === 'color') return colorScore(d.palette, ref.palette, false);
          const distinct = (Bridge.itemForPath(other.video_path)?.folders || []).every(
            (id) => !folders.has(id)
          );
          return d.grid.reduce((s, v, i) => s + v * ref.grid[i], 0) + (distinct && folders.size ? 0.06 : 0);
        },
        valid
      );
    }
    throw new Error('当前参考镜头缺少缩略图，请从已有预览的镜头再试');
  }
  async function colorSearch(target, strict) {
    const data = Search.dataset(),
      color = target[0]?.lab ? null : $('scene-color').value,
      token = ++operation,
      valid = () => token === operation && Search.dataset() === data;
    const values = await scores(data, (d) => colorScore(d.palette, target, strict), valid);
    if (valid()) {
      active = { ...(active?.data === data ? active : null), data, color: values };
      Search.redraw();
      $('results').scrollTop = 0;
      document.dispatchEvent(new CustomEvent('project-cache-color', { detail: { color, target, strict, ranks: [...values] } }));
    }
  }
  function restoreCachedColor(saved) {
    if (!saved?.ranks) return;
    if (saved.color) colorPicker.setColor(saved.color);
    const data = Search.dataset();
    active = { data, color: new Map(saved.ranks) };
    Search.redraw();
  }

  async function refreshCachedColor(saved, matches, valid) {
    if (!saved?.target) return saved;
    const values = await scores(matches, (d) => colorScore(d.palette, saved.target, saved.strict), valid);
    return { ...saved, ranks: [...values] };
  }
  async function composition(matches, payload, signal) {
    const library = eagle.library.path;
    const refImage = new Image();
    refImage.src = payload.image_base64;
    await refImage.decode();
    const ref = describe(refImage);
    const tiny = document.createElement('canvas');
    tiny.width = 128;
    tiny.height = 96;
    const compress = (img) => {
      tiny.getContext('2d').drawImage(img, 0, 0, 128, 96);
      return tiny.toDataURL('image/jpeg', 0.9);
    };
    const reference = compress(refImage);
    const candidates = matches.slice(0, 300);
    const catalog = ThumbDiskCache.frameCatalog();
    const values = new Map();
    let semantic = true;
    for (let i = 0; i < candidates.length; i += 16) {
      if (signal?.aborted || library !== eagle.library.path) throw new DOMException('已取消', 'AbortError');
      const batch = candidates.slice(i, i + 16),
        inputs = [];
      for (const m of batch) {
        const frames = cachedFrames(m, catalog);
        const input = { video_path: m.video_path, frames };
        for (const f of frames) {
          const src = await ThumbLoader.peek(Api.previewUrl(m.video_path, f));
          if (!src) continue;
          const img = new Image();
          img.src = src;
          try {
            await img.decode();
          } catch {
            continue;
          }
          input.thumbnail = compress(img);
          const d = describe(img);
          values.set(
            ArchiveStore.sceneKey(m),
            d.grid.reduce((s, v, j) => s + v * ref.grid[j], 0)
          );
          break;
        }
        inputs.push(input);
      }
      if (semantic) {
        const r = await Api.composition(reference, inputs, signal);
        if (!r.ok || !r.data?.success) throw new Error(r.data?.error || '请加载支持构图比较的配套后端');
        semantic = r.data.available;
        r.data.scores.forEach((s, j) => {
          if (Number.isFinite(s)) values.set(ArchiveStore.sceneKey(batch[j]), s);
        });
      }
    }
    const ranked = candidates.map((m, i) => ({ m, i, layout: values.get(ArchiveStore.sceneKey(m)) }));
    ranked.sort((a, b) => {
      if (a.m.text_similarity != null || b.m.text_similarity != null) {
        const diff = Number(b.m.text_similarity != null) - Number(a.m.text_similarity != null);
        if (diff) return diff;
      }
      const combined = (x) => 0.7 * (x.layout ?? 0) + 0.3 * (1 - x.i / Math.max(1, ranked.length));
      return combined(b) - combined(a);
    });
    return ranked.map(({ m }, i) => ({ ...m, composition_rank: i + 1 })).concat(matches.slice(300));
  }
  function contextGuard() {
    const data = Search.dataset(),
      library = eagle.library.path,
      project = EditProjects.identity();
    return () =>
      data === Search.dataset() && library === eagle.library.path && project === EditProjects.identity();
  }
  async function rows(items, valid) {
    const indexes = await Search.findLibraryIndexes(),
      out = [];
    for (const index of indexes)
      for (let i = 0; i < items.length && valid(); i += 160) {
        const r = await Api.sceneRows(
          index,
          items.slice(i, i + 160).map((x) => x.filePath)
        );
        if (!r.ok || !r.data?.success) throw new Error(r.data?.error || '读取镜头边界失败，请确认后端已更新');
        for (const m of r.data.scenes) {
          const item = Bridge.itemForPath(m.video_path);
          if (!item) continue;
          const fps = Number(m.fps) > 0 && Number.isFinite(Number(m.fps)) ? Number(m.fps) : 25;
          out.push({
            ...m,
            fps,
            eagleItemId: item.id,
            video_name: item.name,
            duration_seconds: (m.end_frame - m.start_frame + 1) / fps,
            start: new Date((m.start_frame / fps) * 1000).toISOString().slice(11, 23),
            end: new Date((m.end_frame / fps) * 1000).toISOString().slice(11, 23),
            similarity: 0,
          });
        }
      }
    return out;
  }
  async function scopedItems() {
    const context = await SearchRecipe.currentContext(),
      map = await Bridge.refreshPathMap();
    return [...map.values()].filter(
      (it) => !context.paths || context.paths.has(Bridge.normalizePath(it.filePath))
    );
  }
  async function expand() {
    const current = contextGuard(), token = ++operation, target = selectedColor();
    const valid = () => current() && token === operation;
    const items = (await scopedItems()).filter((it) =>
      (it.palettes || []).some(
        (p) => Array.isArray(p.color) && p.color.length === 3 && distance(lab(p.color), target) < 38
      )
    );
    const matches = await rows(items, valid);
    const values = await scores(matches, (d) => colorScore(d.palette, target, true), valid);
    if (!valid()) return;
    const hits = matches
      .filter((m) => values.has(ArchiveStore.sceneKey(m)))
      .sort((a, b) => values.get(ArchiveStore.sceneKey(b)) - values.get(ArchiveStore.sceneKey(a)));
    for (const m of hits) {
      m.palette_preview_frame = images.get(m)?.frame;
      m.palette_score = values.get(ArchiveStore.sceneKey(m));
    }
    Warehouse.showDetached();
    await Search.loadResults(hits, '范围内找此色', null, { sortBy: 'sim', grouped: false, minDur: 0 });
    Dom.toast('已找到 ' + hits.length + ' 个有缓存的同色镜头');
  }
  async function readMotion(matches, compute = false) {
    const r = await Api.motion(matches.map(scene), compute);
    if (!r.ok || !Array.isArray(r.data?.results))
      throw new Error(r.data?.error || '运镜服务不可用，请检查后端版本');
    return r.data.results;
  }
  async function batch(folder) {
    if (running) {
      stopMotion = true;
      return;
    }
    running = true;
    stopMotion = false;
    $('motion-batch').textContent = '停止分析';
    const valid = contextGuard();
    let done = 0,
      failed = 0;
    try {
      let list = Search.getSelectedMatches(),
        limit = list?.length || 300;
      if (folder) {
        if ((await SearchRecipe.currentContext()).scope.mode !== 'folders')
          throw new Error('请先在范围选择器中指定文件夹');
        list = await rows(await scopedItems(), valid);
        limit = 300;
      } else list = list || Search.getAllMatches();
      for (let i = 0; i < list.length && done + failed < limit && valid() && !stopMotion; i += 100) {
        const chunk = list.slice(i, i + 100),
          known = await readMotion(chunk);
        const missing = chunk.filter((m, j) => !known[j]?.head).slice(0, limit - done - failed);
        for (let j = 0; j < missing.length && valid() && !stopMotion; j += 5) {
          const result = await readMotion(missing.slice(j, j + 5), true);
          for (const v of result) {
            if (v?.head) done++;
            else failed++;
          }
          $('motion-status').textContent = '已分析 ' + done + '，失败 ' + failed;
        }
      }
      if (folder && valid() && !stopMotion) {
        Warehouse.showDetached();
        await Search.loadResults(list, '指定文件夹的运镜', null, { grouped: false, sortBy: 'sim', minDur: 0 });
      }
      Dom.toast('本批新分析 ' + done + ' 个，失败 ' + failed);
    } finally {
      running = false;
      $('motion-batch').textContent = '继续分析运镜';
    }
  }
  async function motionFilter(reference = null) {
    const valid = contextGuard(),
      data = Search.dataset(),
      values = new Map(),
      token = ++operation;
    const kind = $('motion-kind').value,
      power = $('motion-power').value;
    if (!reference && !kind && !power) {
      active = active?.data === data && active.color ? { data, color: active.color } : null;
      Search.redraw();
      return;
    }
    for (let i = 0; i < data.length && valid() && token === operation; i += 300) {
      const chunk = data.slice(i, i + 300),
        info = await readMotion(chunk);
      chunk.forEach((m, j) => {
        const v = info[j]?.head;
        if (!v) return;
        if (
          reference
            ? v.kind !== reference.kind || ArchiveStore.sceneKey(m) === reference.key
            : (kind === '甩镜／高动感'
                ? v.power !== '高'
                : kind && ![v.kind, v.speed + v.kind].includes(kind)) ||
              (power && power !== v.power)
        )
          return;
        values.set(ArchiveStore.sceneKey(m), reference ? Number(reference.speed === v.speed) : 0);
      });
    }
    if (valid() && token === operation) {
      active = { ...(active?.data === data ? active : null), data, motion: values };
      Search.redraw();
      $('results').scrollTop = 0;
    }
  }
  function motionSince() {
    const key = 'motion-enabled:' + SearchRecipe.normalize(eagle.library.path);
    let since = Number(localStorage.getItem(key));
    if (!since) {
      since = Date.now();
      localStorage.setItem(key, String(since));
    }
    return since;
  }
  function init() {
    if (!$('scene-color')) return;
    colorPicker = createSceneColorPicker(
      () => colorSearch(selectedColor(), true).catch(e => Dom.toast(e.message, true)),
      () => {
        operation++;
        active = active?.data === Search.dataset() && active.motion ? { data: active.data, motion: active.motion } : null;
        Search.redraw();
        document.dispatchEvent(new CustomEvent('project-cache-color'));
      }
    );
    motionSince();
    const results = $('results'),
      saved = Number(localStorage.getItem('shot-card-width'));
    function size(n) {
      results.style.setProperty('--card-min', n + 'px');
      results.classList.add('user-sized');
    }
    if (saved >= 100 && saved <= 400) size(saved);
    results.addEventListener(
      'wheel',
      (e) => {
        if (!e.ctrlKey || !e.deltaY) return;
        e.preventDefault();
        const n = Math.min(
          400,
          Math.max(
            100,
            parseFloat(getComputedStyle(results).getPropertyValue('--card-min')) - Math.sign(e.deltaY) * 16
          )
        );
        size(n);
        localStorage.setItem('shot-card-width', String(n));
      },
      { passive: false }
    );
    const preview = () => {
      const v = $('preview-video');
      if (!v?.videoWidth || v.readyState < 2) return null;
      return describe(v);
    };
    const canvas = $('frame-color-canvas');
    actions('frame-pick-color', () => {
      const v = $('preview-video');
      if (!v.videoWidth || v.readyState < 2) throw new Error('请等待当前帧就绪');
      v.pause();
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      canvas.getContext('2d').drawImage(v, 0, 0);
      $('frame-color-dialog').showModal();
    });
    canvas.onclick = (e) => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height || !canvas.width || !canvas.height) return;
      const x = Math.max(0, Math.min(canvas.width - 1, Math.floor(((e.clientX - rect.left) * canvas.width) / rect.width)));
      const y = Math.max(0, Math.min(canvas.height - 1, Math.floor(((e.clientY - rect.top) * canvas.height) / rect.height)));
      const rgb = Array.from(canvas.getContext('2d').getImageData(x, y, 1, 1).data).slice(0, 3);
      $('frame-color-dialog').close();
      colorPicker.setColor(hex(rgb));
      colorSearch(lab(rgb), false).catch((error) => Dom.toast(error.message, true));
    };
    $('frame-color-dialog').addEventListener('close', () => {
      canvas.width = canvas.height = 1;
    });
    for (const event of ['pause', 'seeked', 'loadeddata'])
      document.addEventListener(
        event,
        (e) => {
          if (e.target.id !== 'preview-video') return;
          const d = preview();
          if (d) swatches($('preview-swatches'), d);
        },
        true
      );
    document.addEventListener('preview-change', () => $('preview-swatches').replaceChildren());
    actions('palette-match', () => {
      const d = preview();
      if (!d) throw new Error('请等待当前帧就绪');
      return colorSearch(d.palette, false);
    });
    actions('color-expand', () => {
      if (!$('scene-color').reportValidity()) return;
      $('color-menu').open = false;
      return expand();
    });
    const reset = () => {
      operation++;
      active = null;
      $('motion-kind').value = '';
      $('motion-power').value = '';
      Search.redraw();
      document.dispatchEvent(new CustomEvent('project-cache-color'));
    };
    actions('shot-reset', reset);
    $('result-filter-clear').addEventListener('click', reset);
    for (const s of [
      '',
      '急推',
      '慢推',
      '急拉',
      '慢拉',
      '左移',
      '右移',
      '上摇',
      '下摇',
      '甩镜／高动感',
      '静止',
    ])
      $('motion-kind').add(new Option(s || '不限方向', s));
    for (const id of ['motion-kind', 'motion-power'])
      $(id).onchange = () => motionFilter().catch((e) => Dom.toast(e.message, true));
    actions('motion-batch', () => batch(false));
    actions('motion-folder', () => batch(true));
    actions('motion-connect', async () => {
      const m = Search.getActiveMatch();
      if (!m) return;
      const valid = contextGuard(),
        [v] = await readMotion([m], true);
      if (!valid() || Search.getActiveMatch() !== m) return;
      if (!v?.tail || v.tail.kind === '未知') throw new Error(v?.error || '未识别到可靠的片尾运镜');
      await motionFilter({ ...v.tail, key: ArchiveStore.sceneKey(m) });
    });
  }
  return { init, cacheThumbnail, order, composition, motionSince, inspirationScores, restoreCachedColor, refreshCachedColor };
})();

/* 时间线导出：把片段按原视频入出点写成 FCP7 XML（xmeml v4），供 Premiere / DaVinci Resolve 直接导入，不转码。 */
const TimelineExport = (() => {
  const { esc, h, toast } = Dom;

  // 常见 NTSC 帧率用整数 timebase + ntsc 标记表示，其余按四舍五入的整数帧率。
  function rateOf(fps) {
    const value = Number(fps) > 0 ? Number(fps) : 25;
    const timebase = Math.round(value);
    const ntsc = Math.abs(value - timebase * 1000 / 1001) < 0.01 && timebase !== value;
    return { fps: value, timebase, ntsc };
  }

  function rateXml(rate) {
    return `<rate><timebase>${rate.timebase}</timebase><ntsc>${rate.ntsc ? 'TRUE' : 'FALSE'}</ntsc></rate>`;
  }

  /* 按片段原始帧边界生成剪辑项；end_frame 为包含帧，xmeml 的 out 为不包含帧。 */
  function clipsFor(matches, handles, mediaInfo) {
    const files = new Map();
    const clips = [];
    for (const match of matches) {
      const item = Bridge.itemForPath(match.video_path);
      const filePath = item?.filePath || match.video_path;
      if (!filePath) continue;
      const start = Math.max(0, Math.round(Number(match.original_start_frame ?? match.start_frame) || 0));
      const end = Math.max(start, Math.round(Number(match.original_end_frame ?? match.end_frame) || start));
      const key = SearchRecipe.normalize(filePath);
      const media = mediaInfo.get(key);
      const rate = rateOf(Number(match.fps) > 0 ? match.fps : media?.fps);
      const audioStreams = media?.audioStreams ?? [null];
      const duration = media?.duration || Number(item?.duration);
      const pad = Math.round(handles * rate.fps);
      const requestedOut = end + 1 + pad;
      const sourceFrames = Number.isFinite(duration) && duration > 0
        ? Math.max(end + 1, Math.ceil(duration * rate.fps)) : requestedOut;
      const outFrame = Math.min(requestedOut, sourceFrames);
      if (!files.has(key)) {
        files.set(key, { id: `file-${files.size + 1}`, filePath, rate, audioStreams, channelCount: audioStreams.reduce((sum, n) => sum + (n || 1), 0), duration: sourceFrames,
          name: item?.name ? `${item.name}${item.ext ? `.${item.ext}` : ''}` : filePath.split(/[\\/]/).pop(),
          width: item?.width, height: item?.height });
      } else files.get(key).duration = Math.max(files.get(key).duration, sourceFrames);
      clips.push({ file: files.get(key), rate, inFrame: Math.max(0, start - pad), outFrame,
        hitFrame: Number.isInteger(match.matched_frame) && match.matched_frame >= start && match.matched_frame <= end ? match.matched_frame : start,
        similarity: match.similarity, aesthetic: match.aesthetic_score, manualScore: match.manualScore?.value,
        name: match.video_name || files.get(key).name });
    }
    return clips;
  }

  function buildXml(matches, { name = '语义搜索片段', audio = true, handles = 0, markers = false, query = '', sequenceFps = null, mediaInfo = new Map() } = {}) {
    if (!Number.isFinite(handles) || handles < 0) throw new Error('前后余量必须是非负秒数');
    const clips = clipsFor(matches, handles, mediaInfo);
    if (!clips.length) throw new Error('所选片段没有可导出的原视频');
    const sequenceRate = sequenceFps == null ? clips[0].rate : rateOf(sequenceFps);
    let cursor = 0;
    let exactEnd = 0;
    const placed = clips.map((clip, index) => {
      exactEnd += (clip.outFrame - clip.inFrame) / clip.rate.fps * sequenceRate.fps;
      const end = Math.max(cursor + 1, Math.round(exactEnd));
      const placedClip = { ...clip, index: index + 1, start: cursor, end };
      cursor = end;
      return placedClip;
    });
    const declared = new Set();
    const fileXml = (clip) => {
      const { file } = clip;
      if (declared.has(file.id)) return `<file id="${file.id}"/>`;
      declared.add(file.id);
      const size = file.width > 0 && file.height > 0
        ? `<samplecharacteristics><width>${file.width}</width><height>${file.height}</height></samplecharacteristics>` : '';
      return `<file id="${file.id}"><name>${esc(file.name)}</name><pathurl>${esc(Bridge.fileUrlForPath(file.filePath))}</pathurl>`
        + `${rateXml(file.rate)}<duration>${file.duration}</duration>`
        + `<media><video>${size}</video>${audio ? file.audioStreams.map((n) => n ? `<audio><channelcount>${n}</channelcount></audio>` : '<audio/>').join('') : ''}</media></file>`;
    };
    function marker(clip) {
      const notes = [query, Number.isFinite(clip.similarity) ? '相似度 ' + clip.similarity.toFixed(2) : '',
        Number.isFinite(clip.aesthetic) ? '美学 ' + clip.aesthetic.toFixed(1) : '',
        Number.isFinite(clip.manualScore) ? '人工评分 ' + clip.manualScore : ''].filter(Boolean).join(' · ');
      return '<marker><name>检索命中</name><comment>' + esc(notes) + '</comment><in>' + clip.hitFrame + '</in><out>-1</out></marker>';
    }
    function clipItem(clip, channel = 0) {
      const id = channel ? `audio-${clip.index}-${channel}` : `video-${clip.index}`;
      const links = audio && clip.file.channelCount ? [
        `<link><linkclipref>video-${clip.index}</linkclipref><mediatype>video</mediatype><trackindex>1</trackindex></link>`,
        ...Array.from({ length: clip.file.channelCount }, (_, i) => `<link><linkclipref>audio-${clip.index}-${i + 1}</linkclipref><mediatype>audio</mediatype><trackindex>${i + 1}</trackindex></link>`),
      ].join('') : '';
      return `<clipitem id="${id}"><name>${esc(clip.name)}</name><duration>${clip.file.duration}</duration>${rateXml(clip.rate)}`
        + `<start>${clip.start}</start><end>${clip.end}</end><in>${clip.inFrame}</in><out>${clip.outFrame}</out>`
        + fileXml(clip)
        + (channel ? `<sourcetrack><mediatype>audio</mediatype><trackindex>${channel}</trackindex></sourcetrack>` : '')
        + links + (markers && !channel ? marker(clip) : '') + '</clipitem>';
    }
    const videoTrack = `<track>${placed.map((clip) => clipItem(clip)).join('')}</track>`;
    const channels = audio ? placed.reduce((max, clip) => Math.max(max, clip.file.channelCount), 0) : 0;
    const audioTrack = Array.from({ length: channels }, (_, i) => '<track>' + placed
      .filter((clip) => i < clip.file.channelCount).map((clip) => clipItem(clip, i + 1)).join('') + '</track>').join('');
    return '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE xmeml>\n<xmeml version="4">'
      + `<sequence id="sequence-1"><name>${esc(name)}</name><duration>${cursor}</duration>${rateXml(sequenceRate)}`
      + `<media><video>${videoTrack}</video><audio>${audioTrack}</audio></media></sequence></xmeml>\n`;
  }

  function safeFileName(name) {
    return String(name || '语义搜索片段').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 80) || '语义搜索片段';
  }

  async function saveText(fileName, text) {
    if (typeof eagle !== 'undefined' && typeof eagle?.dialog?.showSaveDialog === 'function') {
      const result = await eagle.dialog.showSaveDialog({ defaultPath: fileName,
        filters: [{ name: 'FCP7 XML（Premiere / DaVinci）', extensions: ['xml'] }] });
      if (result?.canceled || !result?.filePath) return null;
      await require('fs').promises.writeFile(result.filePath, text, 'utf8');
      return result.filePath;
    }
    const url = URL.createObjectURL(new Blob([text], { type: 'application/xml' }));
    const link = h('a', { href: url, download: fileName });
    document.body.appendChild(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    return fileName;
  }

  async function probeMedia(matches) {
    const files = new Map();
    for (const match of matches) {
      const file = Bridge.itemForPath(match.video_path)?.filePath || match.video_path;
      if (file) files.set(SearchRecipe.normalize(file), file);
    }
    const mediaInfo = new Map();
    if (!files.size || typeof require !== 'function') return { mediaInfo, unknown: files.size };
    const fs = require('fs').promises;
    const path = require('path');
    const execFile = require('util').promisify(require('child_process').execFile);
    const binary = process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe';
    const root = Config.get().projectRoot;
    let command = binary;
    if (typeof root === 'string' && root.trim()) {
      const bundled = path.join(root, 'models', 'ffmpeg', 'bin', binary);
      command = await fs.access(bundled).then(() => bundled, () => binary);
    }
    let unavailable = false;
    const queue = files.entries();
    async function probe() {
      for (const [key, file] of queue) {
        if (unavailable) break;
        try {
          const { stdout } = await execFile(command, ['-v', 'error', '-show_entries',
            'stream=codec_type,channels,duration,avg_frame_rate:format=duration', '-of', 'json', '-i', file], { windowsHide: true, timeout: 5000 });
          const info = JSON.parse(stdout);
          if (!Array.isArray(info.streams)) throw new Error('缺少媒体流信息');
          const video = info.streams.find((track) => track.codec_type === 'video');
          const [frames, seconds] = String(video?.avg_frame_rate || '').split('/').map(Number);
          mediaInfo.set(key, { audioStreams: info.streams.filter((track) => track.codec_type === 'audio')
            .map((track) => Number.isSafeInteger(track.channels) && track.channels > 0 ? track.channels : null),
            duration: Number(video?.duration) || Number(info.format?.duration),
            fps: frames > 0 && seconds > 0 ? frames / seconds : null });
        } catch (error) {
          if (error.code === 'ENOENT') unavailable = true;
        }
      }
    }
    await Promise.all([probe(), probe()]);
    return { mediaInfo, unknown: files.size - mediaInfo.size };
  }

  /* 入口：确认片段数量与音频选项后保存。matches 按当前显示顺序排列。 */
  async function exportMatches(matches, name) {
    if (!matches?.length) { toast('没有可导出的片段', true); return; }
    const audio = h('input', { type: 'checkbox', checked: true });
    const handles = h('input', { type: 'number', min: '0', step: '0.1', value: '0' });
    const markers = h('input', { type: 'checkbox' });
    const fps = h('select', {}, h('option', { value: '', text: '跟随第一个片段' }),
      ...[24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60].map((value) =>
        h('option', { value: String(value), text: Number(value.toFixed(3)) + ' fps' })));
    const currentLibrary = () => typeof eagle !== 'undefined' ? eagle?.library?.path : undefined;
    const library = currentLibrary();
    const query = Search.getLastQuery();
    const confirmed = await Dom.confirm({
      title: '导出时间线',
      body: [
        `将按当前顺序把 ${matches.length} 个片段写入 FCP7 XML，记录原视频路径及入出点，不生成新视频。`,
        'Premiere：文件 → 导入；DaVinci Resolve：文件 → 导入 → 时间线。素材移动后需在剪辑软件中重新链接。',
        h('label', { className: 'scope-toggle' }, audio, ' 导入素材自带的音频轨'),
        h('label', {}, '序列帧率', fps),
        h('label', {}, '前后各保留（秒）', handles),
        h('label', { className: 'scope-toggle' }, markers, ' 写入检索词与片段评分标记'),
      ],
      confirmText: '选择保存位置',
    });
    if (!confirmed) return;
    try {
      const checkLibrary = () => { if (library !== currentLibrary()) throw new Error('素材库已切换，请重新选择片段'); };
      checkLibrary();
      const padding = Number(handles.value);
      if (!Number.isFinite(padding) || padding < 0) throw new Error('前后余量必须是非负秒数');
      const probeMatches = audio.checked || padding > 0 ? matches : matches.filter((match) => !(Number(match.fps) > 0));
      const { mediaInfo, unknown } = await probeMedia(probeMatches);
      checkLibrary();
      const xml = buildXml(matches, { name: name || '语义搜索片段', audio: audio.checked, handles: padding,
        markers: markers.checked, query, sequenceFps: fps.value ? Number(fps.value) : null, mediaInfo });
      const saved = await saveText(`${safeFileName(name)}.xml`, xml);
      if (saved) toast(`已导出 ${matches.length} 个片段的时间线：${saved}${unknown ? `（${unknown} 个文件未能探测，沿用已有时长及所选音轨设置）` : ''}`, false, 6000);
    } catch (error) { toast(`导出失败：${error.message}`, true, 6000); }
  }

  return { exportMatches, buildXml };
})();

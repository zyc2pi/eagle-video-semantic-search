const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

class Element {
  constructor() { this.children = []; this.events = {}; this.dataset = {}; this.style = {}; this.classList = { add() {}, remove() {}, toggle() {} }; }
  appendChild(child) { this.children.push(child); return child; }
  addEventListener(name, fn) { this.events[name] = fn; }
  setAttribute() {}
  removeAttribute() {}
  remove() {}
}

const source = ['thumbLoader', 'fileDedup', 'previewInspector', 'previewPlayer'].map((name) => fs.readFileSync(path.join(__dirname, '..', 'js', name + '.js'), 'utf8')).join('\n')
  + fs.readFileSync(path.join(__dirname, '..', 'js', 'search.js'), 'utf8');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eagle-dedup-test-'));

async function run() {
  // 1) Small identical files (<256KB) in two folders + same-size different file
  const smallBytes = Buffer.from('same-video-payload-1234567890');
  const diffSmallBytes = Buffer.from('diff-video-payload-1234567890');
  assert.strictEqual(smallBytes.length, diffSmallBytes.length);

  const copyA = path.join(tmpDir, 'folderA', 'clip.mp4');
  const copyB = path.join(tmpDir, 'folderB', 'clip.mp4');
  const sameSizeDiff = path.join(tmpDir, 'folderC', 'other.mp4');
  fs.mkdirSync(path.dirname(copyA), { recursive: true });
  fs.mkdirSync(path.dirname(copyB), { recursive: true });
  fs.mkdirSync(path.dirname(sameSizeDiff), { recursive: true });
  fs.writeFileSync(copyA, smallBytes);
  fs.writeFileSync(copyB, smallBytes);
  fs.writeFileSync(sameSizeDiff, diffSmallBytes);

  // 2) Large files (>256KB) differing only in the middle chunk
  const largeSize = 300 * 1024;
  const largeA = Buffer.alloc(largeSize, 0x41);
  const largeB = Buffer.alloc(largeSize, 0x41);
  const largeDiffMid = Buffer.alloc(largeSize, 0x41);
  largeDiffMid[80 * 1024] = 0x42; // 在首、中、尾三个样本之外。

  const bigCopyA = path.join(tmpDir, 'folderA', 'big.mp4');
  const bigCopyB = path.join(tmpDir, 'folderB', 'big.mp4');
  const bigDiff = path.join(tmpDir, 'folderC', 'big_diff.mp4');
  fs.writeFileSync(bigCopyA, largeA);
  fs.writeFileSync(bigCopyB, largeB);
  fs.writeFileSync(bigDiff, largeDiffMid);

  const items = new Map([
    [copyA.toLowerCase(), { id: 'itemA', size: smallBytes.length }],
    [copyB.toLowerCase(), { id: 'itemB', size: smallBytes.length }],
    [sameSizeDiff.toLowerCase(), { id: 'itemC', size: diffSmallBytes.length }],
    [bigCopyA.toLowerCase(), { id: 'bigA', size: largeSize }],
    [bigCopyB.toLowerCase(), { id: 'bigB', size: largeSize }],
    [bigDiff.toLowerCase(), { id: 'bigC', size: largeSize }],
  ]);

  const context = {
    console, require, Buffer, AbortController, setTimeout, clearTimeout,
    CustomEvent: class {},
    document: { body: { dataset: { page: 'search' } }, getElementById: () => null, dispatchEvent() {}, createElement: () => new Element() },
    Config: { get: () => ({ modelName: 'model' }) },
    eagle: { library: { path: 'library' } },
    Bridge: {
      normalizePath: (p) => String(p || '').replace(/\//g, '\\').toLowerCase(),
      itemForPath: (p) => items.get(String(p || '').replace(/\//g, '\\').toLowerCase()) || null,
      isWebPlayable: () => true,
    },
    SearchRecipe: {
      clone: (v) => JSON.parse(JSON.stringify(v)),
      normalize: (p) => p,
      writeTime() {},
    },
    ArchiveStore: { sceneKey: (m) => `${m.video_path}:${m.start_frame}:${m.end_frame}` },
    Api: { previewUrl: () => 'poster' },
  };
  const injection = `
    this.inspect = {
      async setup(matches) { lastMatches = matches; hashBatch = { matches, library: eagle.library.path, hashes: await FileDedup.prepareFileHashes(matches, () => true), checkedPaths: new Set(matches.map((m) => Bridge.normalizePath(m.video_path))) }; displayList = matches.map((_, i) => i); },
      setMatches(matches) { lastMatches = matches; hashBatch = null; displayList = []; },
      scheduleFileHashes,
      getHashBatch: () => hashBatch,
      computeDisplayList,
      disableRender() { render = () => {}; },
    };
  `;
  vm.runInNewContext(source.replace('  return {\n    bindDom,', injection + '  return {\n    bindDom,') + '\nthis.Search = Search; this.FileDedup = FileDedup;', context);
  const { Search, inspect } = context;
  inspect.disableRender();

  const matches = [
    // Copy A scene 1 (higher score)
    { video_path: copyA, eagleItemId: 'itemA', start_frame: 0, end_frame: 24, original_start_frame: 0, original_end_frame: 24, similarity: 112.3 },
    // Copy B scene 1 (overlapping, lower score -> should be hidden when dedupFiles=true)
    { video_path: copyB, eagleItemId: 'itemB', start_frame: 5, end_frame: 28, original_start_frame: 5, original_end_frame: 28, similarity: 106.2 },
    // Copy A scene 2 (non-overlapping -> should be kept)
    { video_path: copyA, eagleItemId: 'itemA', start_frame: 100, end_frame: 150, original_start_frame: 100, original_end_frame: 150, similarity: 95.0 },
    // Copy B scene 2 (overlapping with Copy A scene 2, higher score -> Copy B scene 2 kept, Copy A scene 2 hidden)
    { video_path: copyB, eagleItemId: 'itemB', start_frame: 100, end_frame: 150, original_start_frame: 100, original_end_frame: 150, similarity: 98.5 },
    // Same byte size, different content -> must NOT be merged
    { video_path: sameSizeDiff, eagleItemId: 'itemC', start_frame: 0, end_frame: 24, original_start_frame: 0, original_end_frame: 24, similarity: 90.0 },
  ];

  await inspect.setup(matches);

  // Default dedupFiles=true hides index 1 (Copy B scene 1) and index 2 (Copy A scene 2)
  assert.deepStrictEqual(Array.from(inspect.computeDisplayList()), [0, 3, 4],
    '默认开启隐藏相同文件时跨副本重叠镜头仅保留高分项，同大小不同内容保留');

  // Disable dedupFiles=false keeps all 5
  Search.setArchiveFilter({ dedupFiles: false });
  assert.deepStrictEqual(Array.from(inspect.computeDisplayList()), [0, 1, 3, 2, 4],
    '关闭隐藏相同文件后保留全部副本');

  // Re-enable dedupFiles=true
  Search.setArchiveFilter({ dedupFiles: true });
  assert.deepStrictEqual(Array.from(inspect.computeDisplayList()), [0, 3, 4],
    '重新开启隐藏相同文件后恢复去重');

  // Combine dedupFiles=true with videoLimit=1: Copy A scene 1 (112.3) and Copy B scene 2 (98.5) share content hash -> only 1 kept
  Search.setArchiveFilter({ dedupFiles: true, videoLimit: 1 });
  assert.deepStrictEqual(Array.from(inspect.computeDisplayList()), [0, 4],
    '隐藏相同文件与每素材上限组合时，相同文件副本共用素材配额');

  // Large files (>256KB): identical copies merge, middle-different file stays
  const bigMatches = [
    { video_path: bigCopyA, eagleItemId: 'bigA', start_frame: 0, end_frame: 50, similarity: 88.0 },
    { video_path: bigCopyB, eagleItemId: 'bigB', start_frame: 0, end_frame: 50, similarity: 82.0 },
    { video_path: bigDiff, eagleItemId: 'bigC', start_frame: 0, end_frame: 50, similarity: 80.0 },
  ];
  await inspect.setup(bigMatches);
  Search.setArchiveFilter({ dedupFiles: true, videoLimit: 0 });
  assert.deepStrictEqual(Array.from(inspect.computeDisplayList()), [0, 2],
    '大文件采样相同也须完整校验，未采样处不同的文件不能被隐藏');

  // Validation rejects non-boolean dedupFiles
  assert.throws(() => Search.setArchiveFilter({ dedupFiles: 'yes' }), /片段筛选条件无效/);

  // 3) MP4 files with different moov headers/timestamps (and even different moov sizes) but identical mdat payload
  function box(type, payload) {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + payload.length, 0);
    hdr.write(type, 4, 4, 'ascii');
    return Buffer.concat([hdr, payload]);
  }
  const mdatPayload = Buffer.from('identical-h264-bitstream-payload-0123456789abcdef');
  const diffMdatPayload = Buffer.from('different-h264-bitstream-payload-0123456789abcdef');
  const mp4A = path.join(tmpDir, 'folderA', 'remux_a.mp4');
  const mp4B = path.join(tmpDir, 'folderB', 'remux_b.mp4');
  const mp4Diff = path.join(tmpDir, 'folderC', 'remux_diff.mp4');
  fs.writeFileSync(mp4A, Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', Buffer.from('mvhd-time-1111')), box('mdat', mdatPayload)]));
  fs.writeFileSync(mp4B, Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', Buffer.from('mvhd-time-9999-extra-meta')), box('mdat', mdatPayload)]));
  fs.writeFileSync(mp4Diff, Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', Buffer.from('mvhd-time-1111')), box('mdat', diffMdatPayload)]));
  items.set(mp4A.toLowerCase(), { id: 'mp4A', size: fs.statSync(mp4A).size, duration: 4.2, width: 1920, height: 1080 });
  items.set(mp4B.toLowerCase(), { id: 'mp4B', size: fs.statSync(mp4B).size, duration: 4.2, width: 1920, height: 1080 });
  items.set(mp4Diff.toLowerCase(), { id: 'mp4Diff', size: fs.statSync(mp4Diff).size, duration: 4.2, width: 1920, height: 1080 });

  await inspect.setup([
    { video_path: mp4A, eagleItemId: 'mp4A', start_frame: 0, end_frame: 100, similarity: 103.6 },
    { video_path: mp4B, eagleItemId: 'mp4B', start_frame: 0, end_frame: 100, similarity: 103.6 },
    { video_path: mp4Diff, eagleItemId: 'mp4Diff', start_frame: 0, end_frame: 100, similarity: 99.0 },
  ]);
  Search.setArchiveFilter({ dedupFiles: true, videoLimit: 0 });
  assert.deepStrictEqual(Array.from(inspect.computeDisplayList()), [0, 2],
    'MP4 仅 moov 头/时间戳或头长度不同但 mdat 媒体流相同时应合并，不同 mdat 保留');
  Search.setScopeFilter(new Set([mp4B.toLowerCase()]), 'library');
  assert.deepStrictEqual(Array.from(inspect.computeDisplayList()), [1], '仅在副本所在文件夹内筛选时仍可见该素材');

  // 4) 同分辨率同时长但文件大小相差悬殊的无关文件不触发 open()；前置筛选过滤掉的低分文件也不应触发读盘
  Search.setScopeFilter(null, 'library');
  const hugeBytes = Buffer.alloc(400 * 1024, 0x55);
  const diffBitrateSmall = path.join(tmpDir, 'folderA', 'bitrate_small.mp4');
  const diffBitrateLarge = path.join(tmpDir, 'folderB', 'bitrate_large.mp4');
  fs.writeFileSync(diffBitrateSmall, Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', Buffer.from('mvhd-1')), box('mdat', mdatPayload)]));
  fs.writeFileSync(diffBitrateLarge, Buffer.concat([box('ftyp', Buffer.from('isom0000')), box('moov', Buffer.from('mvhd-2')), box('mdat', hugeBytes)]));
  items.set(diffBitrateSmall.toLowerCase(), { id: 'brSmall', size: fs.statSync(diffBitrateSmall).size, duration: 7.5, width: 1920, height: 1080 });
  items.set(diffBitrateLarge.toLowerCase(), { id: 'brLarge', size: fs.statSync(diffBitrateLarge).size, duration: 7.5, width: 1920, height: 1080 });

  const openedPaths = [];
  const realOpen = fs.promises.open;
  fs.promises.open = async function trackedOpen(p, ...args) {
    openedPaths.push(String(p).toLowerCase());
    return realOpen.call(this, p, ...args);
  };
  try {
    // 仅同分辨率同时长但大小差 400KB 的两个文件不应触发 open
    await context.FileDedup.prepareFileHashes([
      { video_path: diffBitrateSmall, start_frame: 0, end_frame: 20, similarity: 50 },
      { video_path: diffBitrateLarge, start_frame: 0, end_frame: 20, similarity: 49 },
    ], () => true);
    assert.strictEqual(openedPaths.length, 0, '同分辨率同时长但体积相差悬殊的视频不应打开读盘');

    // 低分被 minScore 筛掉的副本，在 minScore=11 时不读盘；放宽到 minScore=5 后自动增量补核并隐藏低分副本
    const lowCopyA = path.join(tmpDir, 'folderA', 'low_a.mp4');
    const lowCopyB = path.join(tmpDir, 'folderB', 'low_b.mp4');
    fs.writeFileSync(lowCopyA, Buffer.from('low-score-identical-stream-abcdef'));
    fs.writeFileSync(lowCopyB, Buffer.from('low-score-identical-stream-abcdef'));
    items.set(lowCopyA.toLowerCase(), { id: 'lowA', size: fs.statSync(lowCopyA).size });
    items.set(lowCopyB.toLowerCase(), { id: 'lowB', size: fs.statSync(lowCopyB).size });

    inspect.setMatches([
      { video_path: copyA, eagleItemId: 'itemA', start_frame: 0, end_frame: 24, similarity: 20 },
      { video_path: lowCopyA, eagleItemId: 'lowA', start_frame: 0, end_frame: 24, similarity: 8 },
      { video_path: lowCopyB, eagleItemId: 'lowB', start_frame: 0, end_frame: 24, similarity: 7 },
    ]);
    Search.setArchiveFilter({ dedupFiles: true, minScore: 11, videoLimit: 0 });
    inspect.scheduleFileHashes();
    await inspect.getHashBatch().ready;
    assert.strictEqual(openedPaths.includes(lowCopyA.toLowerCase()), false, '被 minScore 过滤掉的低分文件不应触发读盘核对');
    assert.strictEqual(openedPaths.includes(lowCopyB.toLowerCase()), false, '被 minScore 过滤掉的低分副本不应触发读盘核对');
    assert.deepStrictEqual(Array.from(inspect.computeDisplayList()), [0]);

    Search.setArchiveFilter({ dedupFiles: true, minScore: 5, videoLimit: 0 });
    inspect.scheduleFileHashes();
    await inspect.getHashBatch().ready;
    assert.strictEqual(openedPaths.includes(lowCopyA.toLowerCase()), true, '放宽 minScore 后应增量补核新露出的副本');
    assert.deepStrictEqual(Array.from(inspect.computeDisplayList()), [0, 1], '补核完成后应隐藏新露出的低分重复副本');

    inspect.setMatches(matches);
    for (const i of [0, 1]) {
      inspect.scheduleFileHashes([i]);
      await inspect.getHashBatch().ready;
    }
    inspect.scheduleFileHashes([0, 1]);
    const combined = inspect.getHashBatch();
    await combined.ready;
    assert.deepStrictEqual(Array.from(inspect.computeDisplayList({ preIdxs: [0, 1] })), [0],
      '两个文件夹各自单独显示后，合并范围仍要核对跨文件夹副本');
    inspect.scheduleFileHashes([1]);
    assert.strictEqual(inspect.getHashBatch(), combined, '收窄已核对的范围应复用同一批次');
  } finally {
    fs.promises.open = realOpen;
  }

  console.log('dedupFiles.test.js passed');
}
run().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

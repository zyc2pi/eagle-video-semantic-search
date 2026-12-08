const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const context = vm.createContext({ require, document: { addEventListener() {} },
  Bridge: { itemForPath: () => null, fileUrlForPath: (file) => file },
  SearchRecipe: { normalize: (file) => file } });
for (const name of ['dom', 'timelineExport']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js', name + '.js'), 'utf8'), context);
}
const timeline = vm.runInContext('TimelineExport', context);
const clip = (video_path, fps, start_frame, end_frame) => ({ video_path, fps, start_frame, end_frame });
const matches = [clip('base.mp4', 25, 0, 24), ...Array.from({ length: 60 }, (_, i) => clip('shots.mp4', 24, i * 12, i * 12 + 11))];
const xml = timeline.buildXml(matches, { audio: false });
assert.match(xml, /<sequence[^>]*><name>[^<]*<\/name><duration>775<\/duration>/);
assert(timeline.buildXml(matches, { audio: false, sequenceFps: 30 }).includes('<duration>930</duration>'));
assert.strictEqual((xml.match(/<clipitem /g) || []).length, 61);
const mediaInfo = new Map([['silent.mp4', { audioStreams: [], duration: 1 }],
  ['music.mp4', { audioStreams: [2], duration: 3 }]]);
const mixed = timeline.buildXml([clip('silent.mp4', 25, 5, 23), clip('music.mp4', 25, 25, 49)],
  { handles: 0.5, markers: true, query: 'A & B', mediaInfo });
assert(mixed.includes('<in>0</in><out>25</out>') && mixed.includes('<in>12</in><out>63</out>'));
assert(!mixed.includes('audio-1-') && mixed.includes('id="audio-2-1"') && mixed.includes('id="audio-2-2"'));
assert(mixed.includes('<comment>A &amp; B</comment><in>25</in>'));
const legacy = timeline.buildXml([{ ...clip('legacy.mp4', null, 5, 64), manualScore: { value: 4 } }],
  { audio: false, sequenceFps: 30, markers: true, mediaInfo: new Map([['legacy.mp4', { fps: 60 }]]) });
assert(legacy.includes('<out>65</out>') && legacy.includes('<end>30</end>'));
assert(legacy.includes('<comment>人工评分 4</comment>'));
const repeated = [clip('unknown.mp4', 25, 0, 24), clip('unknown.mp4', 25, 50, 74)];
for (const order of [repeated, repeated.slice().reverse()]) {
  const padded = timeline.buildXml(order, { audio: false, handles: 0.4 });
  assert(padded.includes('<in>0</in><out>35</out>'));
  assert(padded.includes('<in>40</in><out>85</out>'));
  const fileDeclaration = padded.match(/<file id="file-1">([\s\S]*?)<\/file>/)[1];
  assert(fileDeclaration.includes('<duration>85</duration>'));
}

async function checkDownload(runtime) {
  let downloaded, blob;
  const messages = [];
  const sandbox = vm.createContext({
    ...runtime, Bridge: context.Bridge, SearchRecipe: context.SearchRecipe,
    Search: { getLastQuery: () => '' }, Blob,
    Dom: { esc: String, confirm: async () => true, toast: (message) => messages.push(message),
      h(tag, attrs) {
        return tag === 'a' ? { click() { downloaded = attrs.download; }, remove() {} } : attrs;
      } },
    document: { body: { appendChild() {} } }, setTimeout() {},
    URL: { createObjectURL(value) { blob = value; return 'blob:timeline'; } },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/timelineExport.js'), 'utf8'), sandbox);
  await vm.runInContext('TimelineExport', sandbox).exportMatches(repeated, '测试');
  assert.strictEqual(downloaded, '测试.xml', messages.join('\n'));
  assert((await blob.text()).includes('<xmeml version="4">'));
  assert(messages.some((message) => message.includes('1 个文件未能探测')));
}

(async () => {
  const commands = [];
  const nodeRuntime = { process, Config: { get: () => ({}) },
    require(name) {
      if (name !== 'child_process') return require(name);
      return { execFile(command, args, options, callback) {
        commands.push(command);
        callback(Object.assign(new Error('ffprobe unavailable'), { code: 'ENOENT' }));
      } };
    } };
  await checkDownload(nodeRuntime);
  assert.deepStrictEqual(commands, [process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe']);
  await checkDownload({});
  console.log('timeline frame boundaries, media tracks, probe fallback and browser download passed');
})().catch((error) => { console.error(error); process.exitCode = 1; });

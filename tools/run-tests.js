/* node tools/run-tests.js [单元文件名或 smoke:分段名 ...] */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const tests = path.join(__dirname, '..', 'tests');
const available = fs.readdirSync(tests).filter((name) => name.endsWith('.test.js')).sort();
const selected = process.argv.slice(2);
for (const name of selected.length ? selected : available) {
  const segment = /^smoke:([a-z_]+)$/i.exec(name);
  const file = segment ? 'warehouse.smoke.js' : available.find((item) => item === name || item === name + '.test.js');
  if (!file) throw new Error('未知测试：' + name);
  const env = { ...process.env };
  if (segment) {
    const key = segment[1].toUpperCase();
    const flag = key === 'RESULT_SELECTION' ? key + '_ONLY' : 'WAREHOUSE_' + key + '_ONLY';
    const runner = fs.readFileSync(path.join(tests, file), 'utf8');
    if (!runner.includes('process.env.' + flag)) throw new Error('未知浏览器分段：' + name);
    for (const field of Object.keys(env)) if (/^(WAREHOUSE_\w+|RESULT_SELECTION)_ONLY$/.test(field)) delete env[field];
    env[flag] = '1';
  }
  const result = spawnSync(process.execPath, [path.join(tests, file)], { stdio: 'inherit', env });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

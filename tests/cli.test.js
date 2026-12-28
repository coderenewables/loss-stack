/* Command-line checks, run as a user would.  Usage: node tests/cli.test.js */
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const W = require('../wattodds-items.js');
const LS = require('../engine.js');
let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lossstack-'));
const at = f => path.join(dir, f);
const run = (...a) => spawnSync(process.execPath, [path.join(__dirname, '..', 'cli.js'), ...a], { encoding: 'utf8', cwd: dir });
const json = f => JSON.parse(fs.readFileSync(at(f), 'utf8'));
const summary = path.join(__dirname, 'fixtures', 'energywakecalc-1.0.0.summary.json');
const state = LS.fromJson(W, fs.readFileSync(summary, 'utf8'), LS.defaultState(W, 'wind')).state;

try {
  // the same numbers as the page's engine, and a WattOdds project
  let r = run(summary, '--out', 'r.json', '--wattodds', 'w.json', '--years', '25', '--name', 'Test site');
  ok(r.status === 0, `runs: ${r.stderr}`);
  const o = json('r.json'), want = LS.compute(W, Object.assign({}, state, { years: 25 }));
  ok(o.schema === 'lossstack.results/1' && o.name === 'Test site', 'schema and name');
  ok(o.year1.netGWh === want.net1 && o.average.netGWh === want.netN && o.average.sigma === want.sigmaN && o.average.years === 25, 'results equal the engine');
  ok(o.year1.items.length === W.wind.length && o.year1.items.reduce((a, x) => a + x.lostGWh, 0).toFixed(9) === (o.grossGWh - o.year1.netGWh).toFixed(9), 'item energies add up');
  ok(o.defaultItems.length === 6 && !o.defaultItems.includes('wake_int') && o.defaultItems.includes('env_icing'), `defaults are named: ${o.defaultItems}`);
  ok(o.inputs.input.file === path.basename(summary) && /^[0-9a-f]{64}$/.test(o.inputs.input.sha256) && !JSON.stringify(o).includes(dir), 'input by name and hash, no folder names');
  const p = json('w.json');
  ok(p.schema === 'wind-uncertainty/1' && p.meta.name === 'Test site' && LS.compute(W, LS.fromJson(W, p, state).state).net1 === want.net1, 'WattOdds project');
  run(summary, '--out', 'r2.json', '--years', '25', '--name', 'Test site');
  ok(fs.readFileSync(at('r.json'), 'utf8') === fs.readFileSync(at('r2.json'), 'utf8'), 'the same input gives the same file');

  // --settings supplies the items the input leaves alone
  const mine = LS.defaultState(W, 'wind');
  mine.items.env_icing = { mode: 'entered', choice: 0, entered: { L: 3.3, s: 1, iav: 0 } };
  fs.writeFileSync(at('s.json'), JSON.stringify(mine));
  r = run(summary, '--settings', 's.json', '--out', 'r3.json');
  const ice = json('r3.json').year1.items.find(x => x.id === 'env_icing');
  ok(r.status === 0 && ice.L === 3.3 && ice.source === 'entered' && !ice.default, 'settings are kept');

  // uncertainty files, merged into the results and the project
  const unc = ['gokaatru-mast-1', 'gokaatru-mast-2', 'windwhisper', 'energywakecalc'].map(f => path.join(__dirname, 'fixtures', `uncertainty-${f}.json`));
  r = run(summary, ...unc.flatMap(f => ['--uncertainty', f]), '--out', 'r4.json', '--wattodds', 'w4.json');
  const u = json('r4.json');
  ok(r.status === 0 && u.uncertainty.terms.length === 8 && u.uncertainty.sensitivity.value === 1.45 && u.speedToEnergy.tool === 'EnergyWakeCalc' && u.inputs.uncertainty.length === 4, `uncertainty: ${r.stderr}`);
  run(summary, '--out', 'r5.json');
  ok(u.average.sigma === json('r5.json').average.sigma && u.year1.netGWh === json('r5.json').year1.netGWh, 'losses are computed as before');
  ok(json('w4.json').energy.sens === 1.45, 'the project has the factor');
  const wrong = JSON.parse(fs.readFileSync(unc[2], 'utf8')); wrong.belongs_to.sha256 = 'f6'.repeat(32);
  fs.writeFileSync(at('wrong.json'), JSON.stringify(wrong));

  // refusals: a message, the right code, and no output file
  fs.writeFileSync(at('bad.json'), '{}');
  for (const [args, code, msg] of [
    [['bad.json', '--out', 'x.json'], 1, /bad\.json: LossStack reads/],
    [['none.json', '--out', 'x.json'], 1, /Cannot read none\.json/],
    [[summary], 2, /--out is missing/],
    [['--out', 'x.json'], 2, /one input file/],
    [[summary, '--out', 'x.json', '--years', '99'], 2, /--years must be/],
    [[summary, '--out', 'x.json', '--nope'], 2, /nope/],
    [[summary, '--uncertainty', 'wrong.json', '--out', 'x.json'], 1, /does not belong to the loaded energy summary/],
    [[summary, '--uncertainty', 's.json', '--out', 'x.json'], 1, /not an uncertainty file/],
    [['s.json', '--out', 's.json'], 2, /must all be different/],
  ]) {
    r = run(...args);
    ok(r.status === code && msg.test(r.stderr) && !/\n\s+at /.test(r.stderr), `${args.join(' ')}: ${r.status} ${r.stderr}`);
    ok(!fs.existsSync(at('x.json')), 'no output after a refusal');
  }
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
console.log(`cli: ${n} checks passed`);

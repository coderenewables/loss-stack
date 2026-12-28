/* Uncertainty files: what is accepted, refused and merged. node tests/uncertainty.test.js */
const fs = require('fs'), path = require('path');
const U = require('../uncertainty.js'), LS = require('../engine.js'), W = require('../wattodds-items.js');
let n = 0;
const ok = (c, m) => { if (!c) throw new Error('FAIL: ' + m); n++; };
const near = (a, b, m) => ok(Math.abs(a - b) < 1e-9, `${m}: ${a} vs ${b}`);
const fx = f => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8'));
const cp = o => JSON.parse(JSON.stringify(o));
const g1 = fx('uncertainty-gokaatru-mast-1.json'), g2 = fx('uncertainty-gokaatru-mast-2.json'), ww = fx('uncertainty-windwhisper.json'), ewc = fx('uncertainty-energywakecalc.json');
const summary = fx('energywakecalc-1.0.0.summary.json'), TS = ww.belongs_to.sha256;
const all = [g1, g2, ww, ewc];

// a good file, and one thing wrong at a time
all.forEach(f => ok(U.problems(f).length === 0, `${f.producer.tool}: ${U.problems(f)}`));
const bad = (msg, f, edit) => { const c = cp(f); edit(c); const p = U.problems(c); ok(p.length && msg.test(p.join('; ')), `${msg}: ${p}`); ok(U.merge([c]).error, 'merge refuses it too'); };
bad(/schema is "coderenewables\.uncertainty\/2"/, g1, f => { f.schema = 'coderenewables.uncertainty/2'; });
bad(/schema is missing/, g1, f => { delete f.schema; });
bad(/unknown field "site"/, g1, f => { f.site = 'x'; });
bad(/producer\.version/, g1, f => { delete f.producer.version; });
bad(/without folders/, g1, f => { f.belongs_to.file = '/home/me/client/mast.csv'; });
bad(/not a SHA-256/, g1, f => { f.belongs_to.sha256 = 'abc'; });
bad(/made_from/, ww, f => { f.made_from = ['x']; });
bad(/hub_height_m/, g1, f => { f.hub_height_m = -1; });
bad(/"wake_int" is not an uncertainty term/, g1, f => { f.terms[0].id = 'wake_int'; });
bad(/"constructor" is not/, g1, f => { f.terms[0].id = 'constructor'; });
bad(/given twice/, g1, f => { f.terms.push(cp(f.terms[0])); });
for (const v of [-0.1, 51, NaN, '2', null, undefined]) bad(/must have a value/, g1, f => { f.terms[0].value = v; });
bad(/must be in pct_wind_speed/, g1, f => { f.terms[0].unit = 'pct_energy'; });
bad(/ws_iav must be annual/, g1, f => { f.terms.find(t => t.id === 'ws_iav').time = 'static'; });
bad(/must have a basis/, g1, f => { f.terms[0].basis = 'guess'; });
bad(/method code/, g1, f => { f.terms[0].method = 'Certificate from the client'; });
bad(/covers something/, g1, f => { f.terms[0].covers = ['cup_cal']; });
bad(/can cover only mast items/, g1, f => { f.terms[0].covers = ['mcp']; });
bad(/can cover no mast items/, g1, f => { f.terms.find(t => t.id === 'mcp').covers = ['cup_daq']; });
bad(/not numbers or short codes/, g1, f => { f.terms[0].inputs = { site: 'Hill farm, 57.2 N' }; });
bad(/both given and not estimated/, g1, f => { f.not_estimated.push({ id: 'mcp', reason: 'no_method' }); });
bad(/reason code/, g1, f => { f.not_estimated[0].reason = 'We did not try.'; });
bad(/sensitivity\.value/, ewc, f => { f.sensitivity.value = 9; });
bad(/sensitivity\.stage/, ewc, f => { f.sensitivity.stage = 'net'; });
bad(/holds no terms/, ewc, f => { delete f.sensitivity; });
for (const f of [null, [], 'x', 3]) ok(U.problems(f).length, 'not an object');

// one mast
let m = U.merge([g1]).merged;
ok(m.terms.length === 7 && m.terms.every(t => t.masts === 1), 'one mast keeps its values');
near(m.terms.find(t => t.id === 'mcp').value, g1.terms.find(t => t.id === 'mcp').value, 'one mast mcp');

// several masts: the plain average of σ, not reduced by √masts
m = U.merge(all, TS); ok(!m.error, m.error); m = m.merged;
for (const id of ['cup_cal', 'cup_op', 'cup_mount', 'mcp', 'vert_model', 'lt_period', 'ws_iav']) {
  const [a, b] = [g1, g2].map(f => f.terms.find(t => t.id === id).value), t = m.terms.find(x => x.id === id);
  near(t.value, (a + b) / 2, `${id} average`); ok(t.masts === 2, `${id} masts`);
}
near(m.sensitivity.value, 1.45, 'sensitivity');
ok(m.not_estimated.map(g => g.id).join() === 'ws_dist,horiz_inputs,horiz_sens,vert_repr', 'gaps are kept');
ok(m.notes.length === 0, `nothing to warn about: ${m.notes}`);
ok(JSON.stringify(U.merge([ewc, ww, g2, g1], TS).merged.terms.map(t => [t.id, t.value]).sort()) === JSON.stringify(m.terms.map(t => [t.id, t.value]).sort()), 'the order of the files does not matter');
{ // the weakest basis wins
  const a = cp(g1), b = cp(g2); b.terms.find(t => t.id === 'vert_model').basis = 'assumed'; b.terms.find(t => t.id === 'vert_model').method = 'constant';
  const t = U.merge([a, b]).merged.terms.find(x => x.id === 'vert_model');
  ok(t.basis === 'assumed' && t.method === 'mixed', 'weakest basis, mixed method');
}
{ // a term one mast lacks is not averaged over the others
  const b = cp(g2); b.terms = b.terms.filter(t => t.id !== 'vert_model');
  const r = U.merge([g1, b]).merged;
  ok(!r.terms.some(t => t.id === 'vert_model') && r.not_estimated.some(g => g.id === 'vert_model' && g.reason === 'not_at_every_mast') && r.notes.some(x => /Shear model is given for 1 of 2 masts/.test(x)), 'missing at one mast');
}
const refuse = (msg, files, ts) => { const r = U.merge(files, ts); ok(r.error && msg.test(r.error), `${msg}: ${r.error}`); };
{ const b = cp(g2); b.terms.find(t => t.id === 'mcp').covers = []; refuse(/covers different items/, [g1, b]); }
{ const b = cp(g2); b.belongs_to.sha256 = g1.belongs_to.sha256; refuse(/describe the same data/, [g1, b]); }
{ const b = cp(g2); b.hub_height_m = 100; refuse(/different hub heights/, [g1, b]); }
// never counted twice
{ const b = cp(ww); b.terms.push(cp(g1.terms.find(t => t.id === 'mcp'))); refuse(/comes from both/, [g1, g2, b], TS); }
{ const b = cp(ww); b.terms.push(Object.assign(cp(b.terms[0]), { id: 'vert_prop' })); refuse(/counted twice/, [g1, g2, b], TS); }
{ const b = cp(ww); b.terms[0].covers = ['vert_prop']; refuse(/covered by both/, [g1, g2, b], TS); }
{ const b = cp(ewc); b.belongs_to.sha256 = 'd4'.repeat(32); refuse(/Two EnergyWakeCalc files/, [ewc, b]); }
// one run
{ const b = cp(ww); b.made_from = ['e5'.repeat(32)]; refuse(/not from the same run/, [g1, b]); }
refuse(/does not belong to the loaded energy summary/, [g1, g2, ww], 'f6'.repeat(32));
ok(U.merge([g1, ww], TS).merged.notes.some(x => /made from 1 file whose uncertainty is not loaded/.test(x)), 'a mast left out is said');
ok(U.merge([g1]).merged.notes.some(x => /could not check/.test(x)), 'says when nothing can be checked');

// through the import, in any order, into the WattOdds project
const load = (s, o) => { const r = LS.fromJson(W, cp(o), s); if (r.error) throw new Error(r.error); return r.state; };
for (const order of [[summary, ...all], [...all, summary]]) {
  const s = order.reduce(load, LS.defaultState(W, 'wind')), p = LS.toWattOdds(W, s);
  ok(s.uncertainty.length === 4, 'four files kept');
  ok(p.energy.sensMode === 'entered' && p.energy.sens === 1.45, 'speed-to-energy factor');
  near(p.items.mcp.entered.v, 2.02, 'mcp'); ok(p.items.mcp.evidence.basis === 'calculated', 'with its basis');
  ok(p.items.ref_consistency.mode === 'none' && p.items.ref_consistency.evidence.by === 'mcp', 'covered item');
  ok(p.devices.length === 1 && Object.keys(p.devices[0].items).join() === 'cup_cal,cup_op,cup_mount', 'one mast carries the averages');
  const back = LS.fromJson(W, p, LS.defaultState(W, 'wind')).state;
  ok(JSON.stringify(back.uncertainty) === JSON.stringify(s.uncertainty), 'the files survive the round trip');
}
{
  const s0 = load(LS.defaultState(W, 'wind'), summary), s = [g1, g2].reduce(load, s0);
  near(LS.compute(W, s).sigmaN, LS.compute(W, s0).sigmaN, 'LossStack results are losses only');
  ok(load(s, g1).uncertainty.length === 2, 'loading a file again replaces it');
  const other = cp(summary); other.inputs.timeseries_points.sha256 = 'f6'.repeat(32);
  const r = LS.fromJson(W, other, [ww, ewc].reduce(load, s));
  ok(r.state.uncertainty.length === 0 && /uncertainty files were removed/.test(r.note), 'another energy run drops them and says so');
  const broken = cp(s); broken.uncertainty[0].terms[0].value = -4;
  ok(LS.sanitize(W, broken).uncertainty.length === 0, 'an edited state with a bad file is not used');
  ok(/for wind plants/.test(LS.fromJson(W, g1, LS.defaultState(W, 'solar')).error), 'solar refuses');
  const none = LS.toWattOdds(W, LS.defaultState(W, 'wind'));
  ok(!none.uncertainty && !none.devices && !none.energy.sensMode && /default wind climate/.test(none.meta.notes), 'without files the project is as before, and says where the factor comes from');
}
// WindNudge's factor: the fallback, never over the whole plant's, in any order
{
  const nudge = { tool: 'WindNudge', turbine: { rated_kw: 3000 }, base: { gross_aep_mwh: 9000 }, speed_to_aep_ratio: 1.734 };
  const w = LS.defaultState(W, 'wind'), sens = s => { const e = LS.toWattOdds(W, s).energy; return [e.sensMode, e.sens, (e.sensFrom || {}).tool].join(); };
  let r = LS.fromJson(W, nudge, w);
  ok(sens(r.state) === 'entered,1.734,WindNudge' && /1\.73, for one turbine without wakes/.test(r.note), r.note);
  ok(/WindNudge's, for one turbine/.test(LS.toWattOdds(W, r.state).meta.notes) && !LS.toWattOdds(W, r.state).uncertainty, 'the project says so');
  ok(sens(load(load(r.state, summary), ewc)) === 'entered,1.45,EnergyWakeCalc', 'the plant after WindNudge');
  r = LS.fromJson(W, nudge, [summary, ewc].reduce(load, w));
  ok(sens(r.state) === 'entered,1.45,EnergyWakeCalc' && /\(1\.45\) is kept, not WindNudge's 1\.73/.test(r.note), r.note);
  ok(sens(LS.sanitize(W, Object.assign({}, r.state, { uncertainty: [] }))) === 'entered,1.734,WindNudge', 'and comes back when the plant\'s goes');
  const round = LS.fromJson(W, LS.toWattOdds(W, r.state), w).state;
  ok(round.nudgeFactor === 1.734, 'kept in the saved project');
  for (const v of [0, -1, 9, '1.7', null, NaN]) {
    r = LS.fromJson(W, Object.assign({}, nudge, { speed_to_aep_ratio: v }), w);
    ok(LS.speedFactor(r.state) === null && /not usable/.test(r.note), `factor ${v}`);
  }
  const old = Object.assign({}, nudge); delete old.speed_to_aep_ratio;
  ok(!/factor/.test(LS.fromJson(W, old, w).note), 'a file without one loads as before');
  ok(LS.speedFactor(LS.sanitize(W, { nudgeFactor: 'x' })) === null, 'a bad stored value is dropped');
}
console.log(`uncertainty: ${n} checks passed`);

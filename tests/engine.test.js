/* LossStack engine checks that need nothing but this repository.  Usage: node tests/engine.test.js */
'use strict';
const assert = require('assert');
const W = require('../wattodds-items.js');
const LS = require('../engine.js');
let n = 0;
const ok = (c, m) => { n++; assert.ok(c, m); };
const near = (a, b, m, tol = 1e-9) => ok(Math.abs(a - b) <= tol * Math.max(1, Math.abs(b)), `${m}: ${a} vs ${b}`);

// the item library is complete and every default evaluates to a finite value
for (const t of ['wind', 'solar']) {
  const s = LS.defaultState(W, t); s.solar.bifacial = true; s.storage.enabled = true;
  const r = LS.compute(W, s);
  ok(r.steps1.every(x => Number.isFinite(x.L) && Number.isFinite(x.s) && Number.isFinite(x.after)), `${t}: finite steps`);
  W[t].forEach(d => (d.desc ? d.desc.options : []).forEach((_, i) => {
    const st = LS.defaultState(W, t); st.items[d.id] = { mode: 'desc', choice: i };
    ok(Number.isFinite(LS.compute(W, st).net1), `${t} ${d.id} option ${i}`);
  }));
}

// net = gross × Π(1 − L), independent of order; total loss in % matches
{
  const r = LS.compute(W, LS.defaultState(W, 'wind'));
  const prod = r.steps1.reduce((a, x) => a * (1 - x.L / 100), 1);
  near(r.net1, r.gross * prod, 'cascade');
  near(r.steps1.reduce((a, x) => a + x.lost, 0), r.gross - r.net1, 'step energies add up');
  near(r.groups.reduce((a, g) => a + g.lost, 0), r.gross - r.net1, 'group energies add up');
  near(r.contrib.reduce((a, x) => a + x.share, 0), 1, 'variance shares add to 1');
}

// storage: share 0 costs nothing, σ scales with the share, RTE 100 % costs only aux
{
  const s = LS.defaultState(W, 'solar');
  const base = LS.compute(W, s);
  s.storage = { enabled: true, share: 0 };
  near(LS.compute(W, s).net1, base.net1, 'zero share');
  near(LS.compute(W, s).sigma1, base.sigma1, 'zero share adds no σ');
  s.storage.share = 50;
  s.items.bess_rte = { mode: 'entered', entered: { L: 90, s: 2 } };
  s.items.bess_aux = { mode: 'entered', entered: { L: 2, s: 1 } };
  const r = LS.compute(W, s), st = r.steps1.filter(x => x.storage);
  near(st[0].L, 5, 'RTE loss = share × (100 − RTE)'); near(st[0].s, 1, 'RTE σ × share');
  near(st[1].L, 1, 'aux = share × aux'); near(st[1].s, 0.5, 'aux σ × share');
  near(r.netNoStore1, base.net1, 'net before storage unchanged');
}

// degradation is zero in year 1 and grows with the period
{
  const s = LS.defaultState(W, 'solar'); s.years = 1;
  const r1 = LS.compute(W, s); near(r1.net1, r1.netN, 'year 1 = 1-yr average');
  s.years = 11; const r11 = LS.compute(W, s);
  const deg = r11.stepsN.find(x => x.id === 'degradation');
  near(deg.L, 0.55 * 5, 'average degradation over 11 years = rate × 5');
}

// hostile or broken input never produces NaN, Infinity or a crash
{
  const junk = [null, 42, 'x', [], { tech: 'tidal' }, { wind: { grossGWh: 'abc', nTurbines: -5, ratedMW: 1e9 }, years: 1e6 },
    { items: { wake_int: { mode: 'entered', entered: { L: 500, s: -3, iav: 'z' } }, soiling: { mode: 'desc', choice: 99 }, nope: {} } },
    { tech: 'solar', solar: { dcMWp: 0, acMW: 0, ghi: -1, poaRatio: 99, grossMode: 'entered', grossGWh: '' } }];
  junk.forEach((j, i) => {
    const r = LS.compute(W, j);
    ok([r.net1, r.netN, r.sigma1, r.sigmaN, r.cf1, r.lossPct1].every(Number.isFinite), `junk ${i} gives finite results`);
    ok(r.net1 >= 0, `junk ${i} net not negative`);
  });
  const s = LS.sanitize(W, junk[6]);
  ok(s.items.wake_int.entered.L === 95 && s.items.wake_int.entered.s === 0, 'entered loss clamped');
  ok(s.items.soiling.choice === W.solar.find(d => d.id === 'soiling').desc.options.length - 1, 'choice clamped');
  const z = LS.compute(W, { wind: { grossGWh: 0 } });
  ok(z.net1 === 0 && z.lossPct1 === 0 && Number.isFinite(z.pv1.P90), 'zero gross');
}

// clipping estimate: WattOdds' values at a few ratios (tests/parity.test.js compares the whole curve)
{
  const at = r => LS.RULES.clip_dcac({ dcac: r });
  [[0.8, 0, 0.2], [1.0, 0, 0.2], [1.2, 0.3, 0.2], [1.25, 0.65, 0.325], [1.3, 1, 0.5], [1.5, 3.8, 1.76], [2, 15, 4], [3, 34, 7.8], [5, 34, 7.8]]
    .forEach(([r, L, s]) => { near(at(r).L, L, `clipping L at DC/AC ${r}`); near(at(r).s, s, `clipping σ at DC/AC ${r}`); });
}

// suite files
{
  const cur = LS.defaultState(W, 'wind');
  ok(LS.fromJson(W, '{', cur).error, 'invalid JSON refused');
  ok(LS.fromJson(W, { categories: [] }, cur).error, 'old LossStack v1 config refused with a message');
  ok(LS.fromJson(W, { schema: 'wind-uncertainty/1', tech: 'hybrid', items: {}, plant: {} }, cur).error, 'hybrid refused');
  const wn = LS.fromJson(W, { tool: 'WindNudge', base: { gross_aep_mwh: 16000 }, turbine: { rated_kw: 4500 } }, cur);
  near(wn.state.wind.grossGWh, 16 * 30, 'WindNudge gross × turbines'); near(wn.state.wind.ratedMW, 4.5, 'WindNudge rating');
  const sn = LS.fromJson(W, { tool: 'SolarNudge', data: { annual_ghi_kwhm2: 2000, step_min: 15 }, system: { dc_kwp: 1000, ac_kw: 800 }, base: { poa_kwhm2: 2300, clipping_loss_pct: 2 } }, cur);
  near(sn.state.solar.poaRatio, 1.15, 'SolarNudge POA ratio'); near(sn.state.items.clipping.entered.s, 0.5, 'sub-hourly clipping σ = 25 %');
  const proj = LS.toWattOdds(W, sn.state);
  const back = LS.fromJson(W, JSON.parse(JSON.stringify(proj)), cur);
  near(LS.compute(W, back.state).net1, LS.compute(W, sn.state).net1, 'WattOdds project round trip');
}
// EnergyWakeCalc summary.json from before 1.0.0: gross, plant size and eight wind items, as entered values
{
  const fs = require('fs'), path = require('path');
  const o = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'energywakecalc.summary.json'), 'utf8'));
  const cur = LS.defaultState(W, 'solar');
  const res = LS.fromJson(W, JSON.stringify(o), cur);
  ok(!res.error, 'EnergyWakeCalc summary loads');
  const s = res.state;
  ok(s.tech === 'wind' && s.name === o.name, 'EnergyWakeCalc: wind, project name');
  near(s.wind.grossGWh, o.grossGWh, 'EnergyWakeCalc gross'); ok(s.wind.nTurbines === o.nTurbines, 'EnergyWakeCalc turbines');
  near(s.wind.ratedMW, o.ratedMW, 'EnergyWakeCalc rating'); near(s.wind.nTurbines * s.wind.ratedMW, o.capacityMW, 'nTurbines × ratedMW is the capacity of a mixed fleet');
  ok(o.itemOrder.every(id => s.items[id].mode === 'entered'), 'EnergyWakeCalc items entered');
  o.itemOrder.forEach(id => {
    const e = s.items[id].entered, it = o.items[id];
    ok(e.L === it.L && e.s === it.s && e.iav === (it.iav || 0), `EnergyWakeCalc ${id} L, σ and iav unchanged`);
  });
  ok(s.items.av_wtg.mode === LS.defaultState(W, 'wind').items.av_wtg.mode, 'items it does not model keep their defaults');
  ok(/8 loss items/.test(res.note) && /mixed fleet: 30\.6 MW/.test(res.note), 'EnergyWakeCalc note');
  // its items, multiplied out in LossStack's cascade, give its after-time-series energy
  const r = LS.compute(W, s), mine = new Set(o.itemOrder);
  const steps = r.steps1.filter(x => mine.has(x.id));
  ok(steps.length === 8, 'all eight items in the cascade');
  near(r.gross * steps.reduce((a, x) => a * (1 - x.L / 100), 1), o.afterTsGWh, 'gross × Π(1 − L) = afterTsGWh');
  steps.forEach(x => near(x.s, o.items[x.id].s, `${x.id} σ as given`));
  // and they carry over to a WattOdds project
  const back = LS.fromJson(W, JSON.parse(JSON.stringify(LS.toWattOdds(W, s))), cur);
  near(LS.compute(W, back.state).net1, r.net1, 'EnergyWakeCalc → WattOdds project round trip');
  ok(o.itemOrder.every(id => back.state.items[id].mode === 'entered' && back.state.items[id].entered.L === o.items[id].L), 'entered items survive the round trip');

  // iav (cur_grid, from two or more complete years) is carried; unknown, solar or broken items are ignored
  const o2 = JSON.parse(JSON.stringify(o));
  o2.items.cur_grid.iav = 0.226; o2.items.soiling = { L: 2, s: 1 }; o2.items.made_up = { L: 1, s: 1 }; o2.items.cur_env.L = null;
  const s2 = LS.fromJson(W, o2, cur).state;
  near(s2.items.cur_grid.entered.iav, 0.226, 'cur_grid iav');
  ok(s2.items.soiling.mode === cur.items.soiling.mode && !s2.items.made_up, 'solar and unknown ids ignored');
  ok(s2.items.cur_env.mode === cur.items.cur_env.mode, 'an item without a finite L is left as it was');
  // a gross-only run sets gross and plant size and no items
  const g = LS.fromJson(W, Object.assign({}, o, { items: {} }), cur);
  ok(!g.error && /no loss items: it ran gross energy only/.test(g.note) && g.state.items.wake_int.mode === cur.items.wake_int.mode, 'gross-only summary');
  ok(/schema energywakecalc\.summary\/2/.test(LS.fromJson(W, Object.assign({}, o, { schema: 'energywakecalc.summary/2' }), cur).error), 'other schema version refused');
  ok(LS.fromJson(W, Object.assign({}, o, { grossGWh: 0 }), cur).error, 'no gross refused');
  ok(LS.fromJson(W, Object.assign({}, o, { nTurbines: 0 }), cur).error, 'no turbines refused');
}
// EnergyWakeCalc 1.0.0 fills 15 items: also ambient temperature, electrical and availability
{
  const fs = require('fs'), path = require('path');
  const o = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'energywakecalc-1.0.0.summary.json'), 'utf8'));
  const res = LS.fromJson(W, o, LS.defaultState(W, 'wind')), s = res.state;
  const added = ['env_ext', 'el_eff', 'el_export', 'el_parasitic', 'av_wtg', 'av_bop', 'av_grid'];
  ok(o.itemOrder.length === 15 && added.every(id => o.items[id]), 'the fixture has the 15 items');
  o.itemOrder.forEach(id => {
    const e = s.items[id].entered, it = o.items[id];
    ok(s.items[id].mode === 'entered' && e.L === it.L && e.s === it.s && e.iav === (it.iav || 0), `EnergyWakeCalc 1.0.0 ${id} as given`);
  });
  const r = LS.compute(W, s), steps = r.steps1.filter(x => o.itemOrder.includes(x.id));
  ok(steps.length === 15, 'all 15 items in the cascade');
  near(r.gross * steps.reduce((a, x) => a * (1 - x.L / 100), 1), o.afterTsGWh, '1.0.0: gross × Π(1 − L) = afterTsGWh');
  ok(o.items.av_wtg.iav > 0 && o.items.av_bop.iav > 0, 'the fixture has availability iav');
  const one = LS.compute(W, Object.assign({}, s, { years: 1 })).sigmaN, ten = LS.compute(W, Object.assign({}, s, { years: 10 })).sigmaN;
  ok(ten < one, 'year-to-year variability averages out over 10 years');
  const names = LS.itemsFor(W, 'wind').filter(d => d.hasIav && o.items[d.id] && !Number.isFinite(o.items[d.id].iav)).map(d => d.id);
  ok(names.length > 0 && res.note.includes(`no year-to-year variability for ${names.join(', ')}`), 'the note names items whose iav is missing');
  const all = JSON.parse(JSON.stringify(o)); names.forEach(id => { all.items[id].iav = 0.3; });
  ok(!/year-to-year/.test(LS.fromJson(W, all, LS.defaultState(W, 'wind')).note), 'no such note when every iav is given');
}
console.log(`engine: ${n} checks passed`);

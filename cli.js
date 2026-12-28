#!/usr/bin/env node
/* LossStack from the command line: the same engine as the page, files in and out.
   Copyright 2026 Nithish Seenivasagam (coderenewables.com)
   SPDX-License-Identifier: Apache-2.0

   Usage: node cli.js <input.json> --out <results.json> [--wattodds <project.json>]
                      [--settings <lossstack.json>] [--uncertainty <file.json> ...]
                      [--years <1-40>] [--name <text>]

   <input.json>  what the page imports: a LossStack or WattOdds project, a WindNudge or SolarNudge
                 file, or an EnergyWakeCalc summary.json.
   --settings    a LossStack or WattOdds project read first; the input is laid over it, as on the
                 page. Without it, items the input does not set are LossStack's defaults.
   --uncertainty an uncertainty file from gokaatru, WindWhisper or EnergyWakeCalc; repeat it for more.
                 One that breaks a rule stops the run (docs/uncertainty-files.md).
   Exit code: 0 done, 1 the input was refused or a file could not be read or written, 2 wrong usage.
   The results have no timestamp, so the same input gives the same file. */
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseArgs } = require('util');
const W = require('./wattodds-items.js');
const LS = require('./engine.js');

const USAGE = 'Usage: node cli.js <input.json> --out <results.json> [--wattodds <project.json>] [--settings <lossstack.json>] [--uncertainty <file.json> ...] [--years <1-40>] [--name <text>]';
class Usage extends Error {}

function options(argv) {
  const o = { type: 'string' };
  let a;
  try { a = parseArgs({ args: argv, allowPositionals: true, options: { out: o, wattodds: o, settings: o, uncertainty: { type: 'string', multiple: true }, years: o, name: o, help: { type: 'boolean', short: 'h' } } }); }
  catch (e) { throw new Usage(e.message); }
  if (a.values.help) return { help: true };
  if (a.positionals.length !== 1) throw new Usage('Give one input file.');
  if (!a.values.out) throw new Usage('--out is missing.');
  const y = a.values.years;
  if (y !== undefined && !(/^\d+$/.test(y) && +y >= 1 && +y <= 40)) throw new Usage('--years must be a whole number from 1 to 40.');
  const files = [a.positionals[0], a.values.settings, a.values.out, a.values.wattodds, ...(a.values.uncertainty || [])].filter(Boolean).map(f => path.resolve(f));
  if (new Set(files).size !== files.length) throw new Usage('Input and output files must all be different.');
  return Object.assign({ input: a.positionals[0] }, a.values, y === undefined ? {} : { years: +y });
}

function read(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { throw new Error(`Cannot read ${path.basename(file)} (${e.code || 'error'}).`); }
  return { text, ref: { file: path.basename(file), sha256: crypto.createHash('sha256').update(text).digest('hex') } };
}
function load(file, current) {
  const { text, ref } = read(file);
  const r = LS.fromJson(W, text, current);
  if (r.error) throw new Error(`${ref.file}: ${r.error}`);
  return { state: r.state, note: r.note, ref };
}
function write(file, o) {
  try { fs.writeFileSync(file, JSON.stringify(o, null, 2) + '\n'); } catch (e) { throw new Error(`Cannot write ${path.basename(file)} (${e.code || 'error'}).`); }
}

/* Each item with where its value came from, so a default is never mistaken for a project value. */
const step = (state, D) => x => ({
  id: x.id, name: x.name, group: x.groupName, source: state.items[x.id].mode, default: isDefault(D[x.id], state.items[x.id], state.tech),
  L: x.L, s: x.s, iav: x.iav, beforeGWh: x.before, lostGWh: x.lost, afterGWh: x.after,
});
function isDefault(def, st, tech) {
  const d = LS.defaultState(W, tech).items[def.id];
  if (st.mode !== d.mode) return false;
  if (st.mode === 'desc') return st.choice === d.choice;
  return st.mode !== 'entered' || ['L', 's', 'iav'].every(k => st.entered[k] === d.entered[k]);
}

function results(state, inputs, notes) {
  const r = LS.compute(W, state), D = LS.defById(W);
  const period = (years, net, noStore, lossPct, sigma, pv, steps) => ({ years, netGWh: net, netBeforeStorageGWh: noStore, lossPct, sigma, pLevelsGWh: pv, items: steps.map(step(state, D)) });
  return {
    schema: 'lossstack.results/1',
    inputs, notes,
    library: { source: W.source, commit: W.commit },
    tech: r.tech, name: state.name, capacityMW: r.capacityMW, grossGWh: r.gross,
    pLevelsNote: 'Losses alone, as if the gross energy were known exactly. Not bankable P-values: resource uncertainty is added in WattOdds.',
    year1: period(1, r.net1, r.netNoStore1, r.lossPct1, r.sigma1, r.pv1, r.steps1),
    average: period(r.N, r.netN, r.netNoStoreN, r.lossPctN, r.sigmaN, r.pvN, r.stepsN),
    speedToEnergy: LS.speedFactor(state),
    uncertainty: state.uncertainty.length ? LS.uncertainty.merge(state.uncertainty, state.timeseriesSha256).merged : null,
    defaultItems: r.steps1.filter(x => isDefault(D[x.id], state.items[x.id], state.tech)).map(x => x.id),
    state,
  };
}

function main(argv) {
  const a = options(argv);
  if (a.help) { console.log(USAGE); return 0; }
  const inputs = {}, notes = [];
  let state = LS.defaultState(W, 'wind');
  if (a.settings) { const s = load(a.settings, state); state = s.state; inputs.settings = s.ref; notes.push(s.note); }
  const i = load(a.input, state); inputs.input = i.ref; notes.push(i.note);
  if (a.uncertainty) inputs.uncertainty = [];
  for (const f of a.uncertainty || []) {
    const u = load(f, i.state);
    if (!u.state.uncertainty.length) throw new Error(`${u.ref.file}: this is not an uncertainty file.`);
    i.state = u.state; inputs.uncertainty.push(u.ref); notes.push(u.note);
  }
  state = LS.sanitize(W, Object.assign({}, i.state, a.years ? { years: a.years } : {}, a.name !== undefined ? { name: a.name } : {}));
  const o = results(state, inputs, notes);
  write(a.out, o);
  if (a.wattodds) write(a.wattodds, LS.toWattOdds(W, state));
  notes.forEach(n => console.log(n));
  console.log(`Net ${o.year1.netGWh.toFixed(2)} GWh in year 1 from ${o.grossGWh.toFixed(2)} GWh gross (${o.year1.lossPct.toFixed(1)} % lost).`);
  if (o.defaultItems.length) console.log(`${o.defaultItems.length} items are still LossStack's defaults: ${o.defaultItems.join(', ')}.`);
  return 0;
}

if (require.main === module) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (e) { console.error(e instanceof Usage ? `${e.message}\n${USAGE}` : e.message); process.exitCode = e instanceof Usage ? 2 : 1; }
}
module.exports = { main, results };

/* Uncertainty files (schema coderenewables.uncertainty/1): check them, merge them, and turn them into
   WattOdds item states. No DOM.
   Copyright 2026 Nithish Seenivasagam (coderenewables.com)
   SPDX-License-Identifier: Apache-2.0

   gokaatru, WindWhisper and EnergyWakeCalc each write one file with the terms they can support and the
   ones they cannot. docs/uncertainty-files.md has the format. Nothing is repaired: a file that breaks
   a rule is refused with the reason. */
const Uncertainty = (() => {
  'use strict';
  const SCHEMA = 'coderenewables.uncertainty/1';
  const MERGED = 'coderenewables.uncertainty-merged/1';
  /* The terms are WattOdds' wind items that are not losses (tests/parity.test.js compares the two lists). */
  const ws = (name, o) => Object.assign({ name, unit: 'pct_wind_speed', time: 'static' }, o);
  const en = name => ({ name, unit: 'pct_energy', time: 'static' });
  const TERMS = {
    cup_cal: ws('Anemometer calibration', { device: true }),
    cup_op: ws('Anemometer operational behaviour (class)', { device: true }),
    cup_mount: ws('Mounting and mast flow distortion', { device: true }),
    cup_daq: ws('Data acquisition', { device: true }),
    mast_integrity: ws('Data integrity and sensor condition', { device: true }),
    dir_meas: en('Wind direction measurement'),
    atmos: en('Air density and other parameters'),
    mcp: ws('Long-term correction (MCP)'),
    ref_consistency: ws('Reference data consistency'),
    lt_period: ws('Representativeness of the long-term period'),
    ws_dist: ws('Wind speed distribution'),
    synthesis: ws('Gap filling (on-site data synthesis)'),
    vert_model: ws('Shear model'),
    vert_prop: ws('Measurement errors carried up by the shear'),
    vert_repr: ws('Shear representativeness across the site'),
    horiz_approp: ws('Flow model suitability'),
    horiz_inputs: ws('Terrain and roughness inputs'),
    horiz_sens: ws('Model setting sensitivity'),
    ws_iav: ws('Interannual variability of wind speed', { time: 'annual' }),
    pc_unc: en('Power curve'),
    poi_meter: en('Revenue metering'),
  };
  /* strongest first: an average over masts takes the weakest */
  const BASIS = ['measured', 'calculated', 'documented', 'analyst', 'assumed'];
  const STAGES = ['gross', 'net_after_time_series'];
  const LIMIT = { value: 50, sens: [0.1, 5], terms: 40, files: 20 };
  const CODE = /^[a-z0-9_]{1,60}$/, SHA = /^[0-9a-f]{64}$/, LABEL = /^[\w .+()-]{1,120}$/;

  const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
  const isNum = v => typeof v === 'number' && Number.isFinite(v);
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

  /* What is wrong with a file, as sentences. An empty list means it can be used. */
  function problems(f) {
    const p = [];
    const need = (ok, msg) => { if (!ok) p.push(msg); return ok; };
    const only = (o, keys, where) => Object.keys(o).forEach(k => need(keys.includes(k), `${where} has an unknown field "${k.slice(0, 60)}"`));
    if (!need(isObj(f), 'it is not a JSON object')) return p;
    if (!need(f.schema === SCHEMA, `its schema is ${typeof f.schema === 'string' ? `"${f.schema.slice(0, 60)}"` : 'missing'}; LossStack reads ${SCHEMA}`)) return p;
    only(f, ['schema', 'producer', 'belongs_to', 'made_from', 'hub_height_m', 'terms', 'not_estimated', 'sensitivity'], 'the file');
    if (need(isObj(f.producer), 'producer is missing')) {
      only(f.producer, ['tool', 'version'], 'producer');
      ['tool', 'version'].forEach(k => need(typeof f.producer[k] === 'string' && LABEL.test(f.producer[k]), `producer.${k} is missing or not a short name`));
    }
    if (need(isObj(f.belongs_to), 'belongs_to is missing')) {
      only(f.belongs_to, ['file', 'sha256'], 'belongs_to');
      need(typeof f.belongs_to.file === 'string' && LABEL.test(f.belongs_to.file), 'belongs_to.file must be a file name without folders');
      need(SHA.test(f.belongs_to.sha256), 'belongs_to.sha256 is not a SHA-256');
    }
    if (f.made_from !== undefined) need(Array.isArray(f.made_from) && f.made_from.length <= LIMIT.files && f.made_from.every(x => SHA.test(x)), 'made_from must be a list of SHA-256 values');
    if (f.hub_height_m !== undefined) need(isNum(f.hub_height_m) && f.hub_height_m > 0 && f.hub_height_m <= 400, 'hub_height_m must be between 0 and 400');
    const terms = f.terms === undefined ? [] : f.terms, gaps = f.not_estimated === undefined ? [] : f.not_estimated;
    const seen = new Set();
    if (need(Array.isArray(terms) && terms.length <= LIMIT.terms, 'terms must be a list')) {
      terms.forEach((t, i) => {
        if (!need(isObj(t), `term ${i + 1} is not an object`)) return;
        const id = typeof t.id === 'string' ? t.id.slice(0, 60) : `number ${i + 1}`, d = has(TERMS, id) ? TERMS[id] : null;
        if (!need(d, `"${id}" is not an uncertainty term. Losses belong in the energy summary`)) return;
        only(t, ['id', 'value', 'unit', 'time', 'basis', 'method', 'covers', 'inputs'], id);
        need(!seen.has(id), `${id} is given twice`); seen.add(id);
        need(isNum(t.value) && t.value >= 0 && t.value <= LIMIT.value, `${id} must have a value from 0 to ${LIMIT.value} %`);
        need(t.unit === d.unit, `${id} must be in ${d.unit}`);
        need(t.time === d.time, `${id} must be ${d.time}`);
        need(BASIS.includes(t.basis), `${id} must have a basis: ${BASIS.join(', ')}`);
        need(typeof t.method === 'string' && CODE.test(t.method), `${id} must have a method code`);
        const c = t.covers === undefined ? [] : t.covers;
        if (need(Array.isArray(c) && c.every(x => typeof x === 'string' && has(TERMS, x) && x !== id) && new Set(c).size === c.length, `${id} covers something that is not another term`)) {
          need(c.every(x => !!TERMS[x].device === !!d.device), `${id} can cover ${d.device ? 'only' : 'no'} mast items`);
        }
        if (t.inputs !== undefined) need(isObj(t.inputs) && Object.keys(t.inputs).every(k => CODE.test(k) && (t.inputs[k] === null || typeof t.inputs[k] === 'boolean' || isNum(t.inputs[k]) || (typeof t.inputs[k] === 'string' && CODE.test(t.inputs[k])))), `${id} has inputs that are not numbers or short codes`);
      });
    }
    if (need(Array.isArray(gaps) && gaps.length <= LIMIT.terms, 'not_estimated must be a list')) {
      gaps.forEach((g, i) => {
        if (!need(isObj(g) && typeof g.id === 'string' && has(TERMS, g.id), `not_estimated entry ${i + 1} is not a term`)) return;
        only(g, ['id', 'reason'], `not_estimated ${g.id}`);
        need(typeof g.reason === 'string' && CODE.test(g.reason), `not_estimated ${g.id} must have a reason code`);
        need(!seen.has(g.id), `${g.id} is both given and not estimated, or listed twice`); seen.add(g.id);
      });
    }
    if (f.sensitivity !== undefined && need(isObj(f.sensitivity), 'sensitivity must be an object')) {
      const s = f.sensitivity;
      only(s, ['value', 'stage', 'step_pct'], 'sensitivity');
      need(isNum(s.value) && s.value >= LIMIT.sens[0] && s.value <= LIMIT.sens[1], `sensitivity.value must be from ${LIMIT.sens[0]} to ${LIMIT.sens[1]}`);
      need(STAGES.includes(s.stage), `sensitivity.stage must be ${STAGES.join(' or ')}`);
      need(isNum(s.step_pct) && s.step_pct > 0 && s.step_pct <= 10, 'sensitivity.step_pct must be above 0 and at most 10');
    }
    if (!p.length) need(terms.length || gaps.length || f.sensitivity !== undefined, 'it holds no terms');
    return p;
  }

  const label = f => `${f.producer.tool} (${f.belongs_to.file})`;
  const nameOf = id => TERMS[id].name;

  /* Files of one run, merged. timeseriesSha256: the wind series behind the loaded energy summary, when known.
     Several files from one tool are several masts: each term is their average. Averaging σ, and not
     dividing by √masts, treats the masts' errors as fully related. Returns { merged } or { error }. */
  function merge(files, timeseriesSha256) {
    const fail = error => ({ error });
    for (const f of files) { const p = problems(f); if (p.length) return fail(`The uncertainty file cannot be used: ${p.slice(0, 4).join('; ')}${p.length > 4 ? `; and ${p.length - 4} more` : ''}.`); }
    if (files.length > LIMIT.files) return fail(`At most ${LIMIT.files} uncertainty files can be merged.`);
    const byTool = new Map();
    files.forEach(f => { const t = f.producer.tool; if (!byTool.has(t)) byTool.set(t, []); byTool.get(t).push(f); });
    const notes = [], terms = [], gaps = new Map(), owner = new Map();
    let sensitivity = null;

    /* One run: made_from lists every file upstream, direct or not. So of two files from different tools,
       one must name the other; when neither names anything there is nothing to check. */
    const linked = (f, g) => (f.made_from || []).includes(g.belongs_to.sha256) || (g.made_from || []).includes(f.belongs_to.sha256);
    for (let i = 0; i < files.length; i++) for (let j = 0; j < i; j++) {
      const f = files[i], g = files[j];
      if (f.producer.tool !== g.producer.tool && (f.made_from || g.made_from) && !linked(f, g)) return fail(`${label(f)} and ${label(g)} are not from the same run.`);
    }
    const own = new Set(files.map(f => f.belongs_to.sha256));
    for (const f of files) {
      if (!f.made_from) continue;
      if (timeseriesSha256 && f.belongs_to.sha256 !== timeseriesSha256 && !f.made_from.includes(timeseriesSha256)) return fail(`${label(f)} does not belong to the loaded energy summary: their wind time series differ.`);
      const n = f.made_from.filter(h => !own.has(h) && h !== timeseriesSha256).length;
      if (n) notes.push(`${label(f)} was made from ${n} file${n === 1 ? '' : 's'} whose uncertainty is not loaded.`);
    }
    if (files.length && !(timeseriesSha256 && files.some(f => f.made_from))) notes.push('LossStack could not check that the uncertainty belongs to this energy: load the EnergyWakeCalc summary and the files made after gokaatru.');

    for (const [tool, group] of byTool) {
      if (group.length > 1 && group.some(f => f.made_from)) return fail(`Two ${tool} files are loaded. Only the files of separate masts can be averaged: remove one.`);
      const shas = new Set(group.map(f => f.belongs_to.sha256));
      if (shas.size !== group.length) return fail(`Two ${tool} files describe the same data.`);
      const hubs = group.map(f => f.hub_height_m).filter(isNum);
      if (hubs.length && Math.max(...hubs) - Math.min(...hubs) > 1) return fail(`The ${tool} files are for different hub heights (${[...new Set(hubs)].join(', ')} m).`);
      const ids = [...new Set(group.flatMap(f => (f.terms || []).map(t => t.id)))];
      for (const id of ids) {
        const at = group.map(f => (f.terms || []).find(t => t.id === id)).filter(Boolean);
        if (owner.has(id)) return fail(`${nameOf(id)} comes from both ${owner.get(id)} and ${tool}.`);
        if (at.length < group.length) {
          gaps.set(id, 'not_at_every_mast');
          notes.push(`${nameOf(id)} is given for ${at.length} of ${group.length} masts, so it is not used.`);
          continue;
        }
        const covers = at.map(t => (t.covers || []).slice().sort().join());
        if (new Set(covers).size > 1) return fail(`${nameOf(id)} covers different items in the ${tool} files. Give it the same way for every mast.`);
        owner.set(id, tool);
        const methods = [...new Set(at.map(t => t.method))];
        terms.push({
          id, value: at.reduce((a, t) => a + t.value, 0) / at.length, unit: at[0].unit, time: at[0].time,
          basis: BASIS[Math.max(...at.map(t => BASIS.indexOf(t.basis)))], method: methods.length === 1 ? methods[0] : 'mixed',
          covers: (at[0].covers || []).slice(), tool, version: [...new Set(group.map(f => f.producer.version))].join(', '), masts: at.length,
        });
      }
      group.forEach(f => (f.not_estimated || []).forEach(g => { if (!gaps.has(g.id)) gaps.set(g.id, g.reason); }));
      const sens = group.filter(f => f.sensitivity);
      if (sens.length) {
        if (sensitivity || sens.length > 1) return fail('The speed-to-energy factor is given more than once.');
        sensitivity = Object.assign({}, sens[0].sensitivity, { tool, version: sens[0].producer.version });
      }
    }
    for (const t of terms) for (const c of t.covers) {
      if (owner.has(c)) return fail(`${nameOf(c)} would be counted twice: ${owner.get(c)} gives it, and ${nameOf(t.id)} from ${t.tool} already covers it.`);
      const other = terms.find(x => x !== t && x.covers.includes(c));
      if (other) return fail(`${nameOf(c)} is covered by both ${nameOf(t.id)} and ${nameOf(other.id)}.`);
    }
    const settled = new Set(terms.flatMap(t => [t.id, ...t.covers]));
    return { merged: {
      schema: MERGED, terms, sensitivity,
      not_estimated: [...gaps].filter(([id]) => !settled.has(id)).map(([id, reason]) => ({ id, reason })),
      files: files.map(f => ({ tool: f.producer.tool, version: f.producer.version, file: f.belongs_to.file, sha256: f.belongs_to.sha256 })),
      notes,
    } };
  }
  /* WattOdds item states: the value as entered with its evidence, and covered items excluded. */
  function toItems(merged) {
    const items = {}, device = {};
    const put = (id, st) => { (TERMS[id].device ? device : items)[id] = st; };
    const r4 = v => Math.round(v * 1e4) / 1e4;
    merged.terms.forEach(t => {
      const v = r4(t.value), ev = { src: SCHEMA, tool: t.tool, version: t.version, basis: t.basis, method: t.method, masts: t.masts };
      put(t.id, { mode: 'entered', entered: { v }, evidence: Object.assign({ mode: 'entered', applied: { v } }, ev) });
      t.covers.forEach(c => put(c, { mode: 'none', evidence: Object.assign({ mode: 'none', by: t.id, applied: {} }, ev) }));
    });
    return { items, device };
  }

  return { SCHEMA, MERGED, TERMS, BASIS, STAGES, problems, merge, toItems, nameOf };
})();
if (typeof module !== 'undefined') module.exports = Uncertainty;

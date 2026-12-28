/* LossStack — energy loss stack from gross to the meter.
   Copyright 2026 Nithish Seenivasagam (coderenewables.com)
   SPDX-License-Identifier: Apache-2.0

   No DOM. The loss arithmetic and the loss uncertainty follow WattOdds' engine exactly
   (src/engine.js in coderenewables/renewables-uncertainty), so a stack built here gives the
   same P50 and the same loss uncertainty once opened in WattOdds:
     net        = gross × Π(1 − L/100)                         (losses compound)
     variance  += (s/η)² + (iav/η)² / N,  η = max(0.05, 1 − L/100)
     horizon items (module degradation): L and s are yearly rates; over N years
                  the average loss is L × (N − 1)/2 and its σ is s × (N − 1)/2
   Storage is LossStack's own step: only the share of energy routed through the battery
   pays the round-trip and auxiliary losses, and their σ is scaled by the same share. */
const LossStack = (() => {
  'use strict';
  const U = typeof module !== 'undefined' ? require('./uncertainty.js') : Uncertainty;
  const Z = { P50: 0, P75: 0.6744898, P90: 1.2815516, P95: 1.6448536, P99: 2.3263479 };
  const PLEVELS = ['P50', 'P75', 'P90', 'P95', 'P99'];
  const num = (v, d) => { const n = typeof v === 'string' && v.trim() === '' ? NaN : Number(v); return Number.isFinite(n) ? n : d; };
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  /* WattOdds' clipping estimate from the DC/AC ratio (library.js clipL): a line between typical
     simulated values. tools/sync-wattodds.js refuses to sync while a rule here differs from WattOdds. */
  const CLIP_PTS = [[1.0, 0], [1.1, 0.1], [1.2, 0.3], [1.3, 1.0], [1.4, 2.2], [1.5, 3.8], [1.7, 8], [2.0, 15], [2.5, 26], [3.0, 34]];
  const clipL = r => {
    if (!(r > CLIP_PTS[0][0])) return 0;
    for (let i = 1; i < CLIP_PTS.length; i++) {
      const [x0, y0] = CLIP_PTS[i - 1], [x1, y1] = CLIP_PTS[i];
      if (r <= x1) return +(y0 + (y1 - y0) * (r - x0) / (x1 - x0)).toFixed(2);
    }
    return CLIP_PTS[CLIP_PTS.length - 1][1];
  };
  const RULES = { clip_dcac: ctx => { const L = clipL(ctx.dcac); return { L, s: Math.max(0.2, Math.min(0.5 * L, 1 + 0.2 * L)) }; } };
  const WHEN = { bifacial: ctx => !!ctx.bifacial };

  /* Groups in the order energy meets them on the way from the resource to the meter. */
  const ORDER = {
    wind: [
      ['turbine_interaction', 'Wakes and blockage'],
      ['turbine_performance', 'Turbine performance'],
      ['environmental', 'Environmental'],
      ['storage', 'Storage round trip'],
      ['electrical', 'Electrical'],
      ['availability', 'Availability'],
      ['curtailment', 'Curtailment'],
    ],
    solar: [
      ['plane_of_array', 'Plane of array'],
      ['shading_optical', 'Shading and optics'],
      ['thermal', 'Temperature'],
      ['module', 'Modules'],
      ['dc_inverter', 'DC side and inverter'],
      ['storage', 'Storage round trip'],
      ['electrical', 'Electrical'],
      ['availability', 'Availability'],
      ['curtailment', 'Curtailment'],
      ['degradation', 'Degradation'],
    ],
  };

  const MODES = ['desc', 'default', 'entered', 'none'];

  function itemsFor(W, tech) { return tech === 'solar' ? W.solar : W.wind; }
  function defById(W) {
    const m = {};
    [...W.wind, ...W.solar, ...W.storage].forEach(d => { m[d.id] = d; });
    return m;
  }

  /* ---------- state ---------- */
  function itemDefaultState(def) {
    const v = def.def && !def.def.fn ? def.def : { L: 0, s: 0 };
    return { mode: def.defaultMode, choice: def.desc ? def.desc.def || 0 : 0, entered: { L: num(v.L, 0), s: num(v.s, 0), iav: num(v.iav, 0) } };
  }
  function defaultState(W, tech) {
    const items = {};
    [...W.wind, ...W.solar, ...W.storage].forEach(d => { if (!items[d.id]) items[d.id] = itemDefaultState(d); });
    return {
      schema: 'lossstack/1',
      tech: tech === 'solar' ? 'solar' : 'wind',
      name: '',
      wind: { nTurbines: 30, ratedMW: 5, grossGWh: 525 },
      solar: { dcMWp: 130, acMW: 100, mount: 'fixed', bifacial: false, grossMode: 'irradiation', ghi: 1900, poaRatio: 1.10, grossGWh: 270 },
      storage: { enabled: false, share: 30 },
      years: 10,
      items,
      uncertainty: [],        // uncertainty files, as loaded (uncertainty.js)
      nudgeFactor: null,      // WindNudge's speed-to-energy factor: one turbine, no wakes
      timeseriesSha256: null, // the wind series behind an EnergyWakeCalc summary
    };
  }

  /* Rebuild a state from anything (saved, imported, typed) with every number checked. */
  function sanitize(W, raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    const s = defaultState(W, r.tech);
    s.name = typeof r.name === 'string' ? r.name.slice(0, 120) : '';
    const w = r.wind || {}, p = r.solar || {}, b = r.storage || {};
    s.wind.nTurbines = Math.round(clamp(num(w.nTurbines, s.wind.nTurbines), 1, 2000));
    s.wind.ratedMW = clamp(num(w.ratedMW, s.wind.ratedMW), 0.1, 30);
    s.wind.grossGWh = clamp(num(w.grossGWh, s.wind.grossGWh), 0, 1e6);
    s.solar.dcMWp = clamp(num(p.dcMWp, s.solar.dcMWp), 0.01, 1e5);
    s.solar.acMW = clamp(num(p.acMW, s.solar.acMW), 0.01, 1e5);
    s.solar.mount = p.mount === 'tracker' ? 'tracker' : 'fixed';
    s.solar.bifacial = !!p.bifacial;
    s.solar.grossMode = p.grossMode === 'entered' ? 'entered' : 'irradiation';
    s.solar.ghi = clamp(num(p.ghi, s.solar.ghi), 1, 3500);
    s.solar.poaRatio = clamp(num(p.poaRatio, s.solar.poaRatio), 0.5, 1.6);
    s.solar.grossGWh = clamp(num(p.grossGWh, s.solar.grossGWh), 0, 1e6);
    s.storage.enabled = !!b.enabled;
    s.storage.share = clamp(num(b.share, s.storage.share), 0, 100);
    s.years = Math.round(clamp(num(r.years, s.years), 1, 40));
    s.nudgeFactor = factorOk(r.nudgeFactor) ? r.nudgeFactor : null;
    s.timeseriesSha256 = typeof r.timeseriesSha256 === 'string' && /^[0-9a-f]{64}$/.test(r.timeseriesSha256) ? r.timeseriesSha256 : null;
    const files = Array.isArray(r.uncertainty) ? r.uncertainty : [];
    if (files.length && !U.merge(files, s.timeseriesSha256).error) s.uncertainty = JSON.parse(JSON.stringify(files));
    const D = defById(W), its = r.items || {};
    Object.keys(s.items).forEach(id => {
      const src = its[id]; if (!src || typeof src !== 'object') return;
      const def = D[id], st = s.items[id];
      if (MODES.includes(src.mode) && (src.mode !== 'desc' || def.desc)) st.mode = src.mode;
      if (def.desc) st.choice = Math.round(clamp(num(src.choice, st.choice), 0, def.desc.options.length - 1));
      const e = src.entered || {};
      if (def.domain === 'bess') {
        const lim = def.id === 'bess_rte' ? [40, 100] : [0, 30];
        st.entered = { L: clamp(num(e.L, st.entered.L), lim[0], lim[1]), s: clamp(num(e.s, st.entered.s), 0, 30), iav: 0 };
      } else {
        st.entered = { L: clamp(num(e.L, st.entered.L), -30, 95), s: clamp(num(e.s, st.entered.s), 0, 50), iav: clamp(num(e.iav, st.entered.iav), 0, 30) };
      }
    });
    return s;
  }

  /* ---------- items ---------- */
  function context(state) {
    const p = state.solar;
    return { tech: state.tech, dcac: p.dcMWp / Math.max(0.01, p.acMW), bifacial: p.bifacial };
  }
  function asOut(v) { return v && typeof v === 'object' ? { L: num(v.L, 0), s: num(v.s ?? v.sigma, 0), iav: num(v.iav, 0) } : { L: 0, s: num(v, 0), iav: 0 }; }
  function valueOf(def, rule, ctx) { return rule && rule.fn ? RULES[rule.fn](ctx) : rule; }

  /* The value an item takes in its current mode, exactly as WattOdds evaluates it. */
  function evalItem(def, st, ctx) {
    const mode = st && st.mode ? st.mode : def.defaultMode;
    let o;
    if (mode === 'none') o = { L: 0, s: 0, iav: 0 };
    else if (mode === 'desc' && def.desc) {
      const opts = def.desc.options;
      const i = clamp(Math.round(num(st && st.choice, def.desc.def || 0)), 0, opts.length - 1);
      const op = opts[i];
      o = asOut(op.fn ? RULES[op.fn](ctx) : op.v);
    } else if (mode === 'entered') {
      const e = (st && st.entered) || {};
      o = { L: num(e.L, 0), s: num(e.s, 0), iav: num(e.iav, 0) };
    } else o = asOut(valueOf(def, def.def, ctx));
    o.s = Math.max(0, num(o.s, 0));
    o.iav = def.domain === 'bess' ? 0 : Math.max(0, num(o.iav, 0));
    o.L = def.domain === 'bess' ? o.L : clamp(num(o.L, 0), -30, 95);
    o.mode = mode === 'desc' && !def.desc ? 'default' : mode;
    return o;
  }
  function describe(def, st) {
    const mode = st && st.mode ? st.mode : def.defaultMode;
    if (mode === 'none') return 'Excluded';
    if (mode === 'entered') return 'Your value';
    if (mode === 'desc' && def.desc) return def.desc.options[clamp(Math.round(num(st.choice, 0)), 0, def.desc.options.length - 1)].label;
    return 'Generic value';
  }

  /* ---------- the stack ---------- */
  function lossAt(L, s, time, N) {
    if (time !== 'horizon') return { L, s };
    const f = Math.max(0, (N - 1) / 2);
    return { L: L * f, s: s * f };
  }
  function grossOf(state) {
    if (state.tech === 'solar') {
      const p = state.solar;
      return p.grossMode === 'entered' ? p.grossGWh : p.dcMWp * p.ghi * p.poaRatio / 1000;
    }
    return state.wind.grossGWh;
  }
  function capacityOf(state) { return state.tech === 'solar' ? state.solar.acMW : state.wind.nTurbines * state.wind.ratedMW; }

  /* One pass of the stack at horizon N (years). Returns every step with its energy. */
  function cascade(W, state, N) {
    const ctx = context(state);
    const D = defById(W);
    const gross = Math.max(0, grossOf(state));
    const groups = ORDER[state.tech];
    const defs = itemsFor(W, state.tech).filter(d => !d.when || WHEN[d.when](ctx));
    const steps = [];
    let e = gross, eNoStore = gross, varSum = 0, varNoStore = 0;
    const share = state.storage.enabled ? state.storage.share / 100 : 0;
    groups.forEach(([gid, gname]) => {
      let list;
      if (gid === 'storage') {
        if (!state.storage.enabled) return;
        list = W.storage.map(def => {
          const v = evalItem(def, state.items[def.id], ctx);
          const raw = def.id === 'bess_rte' ? 100 - v.L : v.L; // RTE 86 % → 14 % lost on the stored energy
          return { def, v, L: raw * share, s: v.s * share, iav: 0, time: 'static', storage: true, raw };
        });
      } else {
        list = defs.filter(d => (gid === 'plane_of_array' ? d.cat === 'plane_of_array' : d.cat === gid)).map(def => {
          const v = evalItem(def, state.items[def.id], ctx);
          const la = lossAt(v.L, v.s, def.time, N);
          return { def, v, L: la.L, s: la.s, iav: def.time === 'horizon' ? 0 : v.iav, time: def.time, storage: false, raw: v.L };
        });
      }
      list.forEach(x => {
        const before = e;
        const lost = before * x.L / 100;
        e = before - lost;
        if (!x.storage) eNoStore -= eNoStore * x.L / 100;
        const eta = Math.max(0.05, 1 - x.L / 100);
        const v = (x.s / eta) ** 2 + (x.iav / eta) ** 2 / N;
        varSum += v; if (!x.storage) varNoStore += v;
        steps.push({
          id: x.def.id, name: x.def.name, group: gid, groupName: gname, cat: x.def.cat, sub: x.def.sub,
          mode: x.v.mode, choiceLabel: describe(x.def, state.items[x.def.id]),
          rawL: x.raw, rawS: x.v.s, L: x.L, s: x.s, iav: x.iav, time: x.time, storage: x.storage,
          before, after: e, lost, variance: v, excluded: x.v.mode === 'none',
        });
      });
    });
    return { gross, net: e, netNoStore: eNoStore, sigma: Math.sqrt(varSum), sigmaNoStore: Math.sqrt(varNoStore), steps, defs: D };
  }

  function pvalues(p50, sigma) {
    const o = {};
    PLEVELS.forEach(p => { o[p] = p50 * Math.max(0, 1 - Z[p] * sigma / 100); });
    return o;
  }

  function compute(W, rawState) {
    const state = sanitize(W, rawState);
    const N = state.years;
    const y1 = cascade(W, state, 1);
    const yN = cascade(W, state, N);
    const cap = capacityOf(state);
    const groups = [];
    ORDER[state.tech].forEach(([gid, gname]) => {
      const st = y1.steps.filter(x => x.group === gid);
      if (!st.length) return;
      const before = st[0].before, after = st[st.length - 1].after;
      groups.push({ id: gid, name: gname, before, after, lost: before - after, L: before > 0 ? (1 - after / before) * 100 : 0, variance: st.reduce((a, x) => a + x.variance, 0), steps: st });
    });
    const tot1 = y1.sigma ** 2;
    const contrib = y1.steps.filter(x => x.variance > 0).map(x => ({ id: x.id, name: x.name, group: x.groupName, variance: x.variance, share: tot1 > 0 ? x.variance / tot1 : 0 })).sort((a, b) => b.variance - a.variance);
    return {
      state, tech: state.tech, N,
      gross: y1.gross, capacityMW: cap,
      net1: y1.net, netNoStore1: y1.netNoStore, netN: yN.net, netNoStoreN: yN.netNoStore,
      lossPct1: y1.gross > 0 ? (1 - y1.net / y1.gross) * 100 : 0,
      lossPctN: yN.gross > 0 ? (1 - yN.net / yN.gross) * 100 : 0,
      sigma1: y1.sigma, sigmaN: yN.sigma, sigmaNoStore1: y1.sigmaNoStore, sigmaNoStoreN: yN.sigmaNoStore,
      pv1: pvalues(y1.net, y1.sigma), pvN: pvalues(yN.net, yN.sigma),
      cf1: cap > 0 ? y1.net * 1000 / (cap * 8760) : 0, grossCf: cap > 0 ? y1.gross * 1000 / (cap * 8760) : 0,
      dcac: context(state).dcac,
      steps1: y1.steps, stepsN: yN.steps, groups, contrib,
    };
  }

  /* ---------- WattOdds project file ---------- */
  /* A project WattOdds can import (Import project file). WattOdds fills every part not given
     here (resource, measurement, extrapolation) with its own defaults. Storage is modelled by
     WattOdds' hourly simulation, so the P50 passed on is generation before storage, and the
     round-trip and auxiliary values travel as WattOdds' battery items. */
  function toWattOdds(W, rawState, result) {
    const state = sanitize(W, rawState);
    const r = result || compute(W, state);
    const items = {};
    [...itemsFor(W, state.tech), ...W.storage].forEach(def => {
      const st = state.items[def.id];
      const o = { mode: st.mode };
      if (st.mode === 'desc') o.choice = st.choice;
      if (st.mode === 'entered') o.entered = def.domain === 'loss' ? { L: st.entered.L, s: st.entered.s, iav: st.entered.iav } : { L: st.entered.L, s: st.entered.s };
      items[def.id] = o;
    });
    const merged = state.tech === 'wind' && state.uncertainty.length ? U.merge(state.uncertainty, state.timeseriesSha256).merged : null;
    const unc = merged ? U.toItems(merged) : { items: {}, device: {} }, S = speedFactor(state), farm = merged && merged.sensitivity;
    Object.assign(items, unc.items);
    const nTerms = merged ? merged.terms.length : 0;
    const solarComputed = state.tech === 'solar' && state.solar.grossMode === 'irradiation';
    const name = state.name || (state.tech === 'solar' ? `${fmtNum(state.solar.acMW)} MWac solar loss stack` : `${fmtNum(capacityOf(state))} MW wind loss stack`);
    const p = {
      schema: 'wind-uncertainty/1',
      tech: state.tech,
      meta: {
        name, site: '',
        notes: `Plant losses from LossStack (lossstack.coderenewables.com) on ${new Date().toISOString().slice(0, 10)}. `
          + (solarComputed ? 'Gross from DC capacity × plane-of-array irradiation, as WattOdds computes it. '
            : `P50 entered as LossStack's year-1 net before storage: ${r.netNoStore1.toFixed(2)} GWh/yr from ${r.gross.toFixed(2)} GWh/yr gross. `)
          + (nTerms || farm ? `Uncertainty files gave ${nTerms} resource term${nTerms === 1 ? '' : 's'}${farm ? ' and the speed-to-energy factor' : ''}; the other resource, measurement and extrapolation items are WattOdds defaults.`
            : 'Resource, measurement and extrapolation items are WattOdds defaults: set them for your site.')
          + (S && !farm ? ' The speed-to-energy factor is WindNudge\'s, for one turbine without wakes.' : '')
          + (state.tech === 'wind' && !S ? ' The speed-to-energy factor comes from WattOdds\' default wind climate until you set yours.' : '')
          + (state.storage.enabled ? ` Storage: ${state.storage.share} % of energy routed through the battery; set its size under Battery storage.` : ''),
        example: false, updated: new Date().toISOString(),
      },
      plant: state.tech === 'wind' ? { nTurbines: state.wind.nTurbines, ratedMW: state.wind.ratedMW } : {},
      energy: solarComputed ? { p50Mode: 'computed', p50: 0 } : { p50Mode: 'entered', p50: r.netNoStore1 },
      horizon: { life: 25 },
      view: { horizon: state.years === 1 ? 1 : 10 },
      items,
      lossstack: { schema: 'lossstack/1', state },
    };
    if (S) Object.assign(p.energy, { sensMode: 'entered', sens: S.value, sensFrom: S });
    if (Object.keys(unc.device).length) p.devices = [{ type: 'mast', items: unc.device }];
    if (merged) p.uncertainty = { schema: merged.schema, files: merged.files, sensitivity: farm || null, not_estimated: merged.not_estimated, notes: merged.notes };
    if (state.tech === 'solar') {
      p.pv = { dcMWp: state.solar.dcMWp, acMW: state.solar.acMW, mount: state.solar.mount, bifacial: state.solar.bifacial, ghi: state.solar.ghi, poaRatio: state.solar.poaRatio };
    }
    return p;
  }
  function fmtNum(n) { return Math.round(n * 10) / 10; }

  /* ---------- reading files from the suite ---------- */
  /* Accepts a LossStack export, a WattOdds project that came from LossStack, a WattOdds project
     made in WattOdds, a WindNudge JSON or a SolarNudge JSON. Returns { state, note } or { error }. */
  function fromJson(W, text, current) {
    let o;
    try { o = typeof text === 'string' ? JSON.parse(text) : text; } catch (e) { return { error: 'That is not valid JSON.' }; }
    if (!o || typeof o !== 'object') return { error: 'That file holds no settings LossStack can read.' };
    const base = sanitize(W, current || defaultState(W));
    if (typeof o.schema === 'string' && /^coderenewables\.uncertainty\//.test(o.schema)) return addUncertainty(W, base, o);
    if (o.schema === 'lossstack/1') return { state: sanitize(W, o), note: 'Loaded the LossStack settings.' };
    if (o.lossstack && o.lossstack.schema === 'lossstack/1') return { state: sanitize(W, o.lossstack.state), note: 'Loaded the LossStack settings carried in the WattOdds project.' };
    if (o.tool === 'WindNudge' && o.base && o.turbine) {
      const s = base; s.tech = 'wind';
      const rated = num(o.turbine.rated_kw, 0) / 1000, g = num(o.base.gross_aep_mwh, 0) / 1000;
      if (!(rated > 0 && g > 0)) return { error: 'This WindNudge file has no gross energy or rated power.' };
      s.wind.ratedMW = clamp(rated, 0.1, 30);
      s.wind.grossGWh = g * s.wind.nTurbines;
      s.timeseriesSha256 = null; // no longer EnergyWakeCalc's energy
      const ratio = o.speed_to_aep_ratio, had = speedFactor(sanitize(W, s));
      s.nudgeFactor = factorOk(ratio) ? ratio : null;
      const farm = had && had.tool !== 'WindNudge';
      const factor = !s.nudgeFactor ? (ratio === undefined ? '' : ' Its speed-to-energy factor is not usable and was left out.')
        : farm ? ` ${had.tool}'s speed-to-energy factor for the whole plant (${had.value.toFixed(2)}) is kept, not WindNudge's ${ratio.toFixed(2)}.`
          : ` Its speed-to-energy factor (${ratio.toFixed(2)}, for one turbine without wakes) goes to WattOdds until you load EnergyWakeCalc's.`;
      return { state: sanitize(W, s), note: `Gross set from WindNudge: ${g.toFixed(2)} GWh/yr per turbine × ${s.wind.nTurbines} turbines, free-stream with no wakes. Change the turbine count if needed.${factor}` };
    }
    if (o.tool === 'EnergyWakeCalc') {
      if (o.schema !== 'energywakecalc.summary/1') return { error: `This EnergyWakeCalc summary is ${o.schema ? `schema ${o.schema}` : 'missing its schema'}; LossStack reads energywakecalc.summary/1.` };
      const s = base; s.tech = 'wind';
      const g = num(o.grossGWh, 0), n = Math.round(num(o.nTurbines, 0)), r = Math.round(num(o.ratedMW, 0) * 1e6) / 1e6; // capacity / n, without float noise
      if (!(g > 0 && n >= 1 && r > 0)) return { error: 'This EnergyWakeCalc summary has no gross energy, turbine count or rated power.' };
      Object.assign(s.wind, { grossGWh: g, nTurbines: n, ratedMW: r });
      const c1 = o.inputs && o.inputs.timeseries_points;
      s.timeseriesSha256 = c1 && typeof c1.sha256 === 'string' ? c1.sha256.toLowerCase() : null;
      const clash = s.uncertainty.length ? U.merge(s.uncertainty, s.timeseriesSha256).error : null;
      if (clash) s.uncertainty = [];
      if (o.name) s.name = String(o.name);
      const wind = new Set(W.wind.map(d => d.id)), set = [], D = defById(W), noIav = [];
      Object.keys(o.items || {}).forEach(id => {
        const it = o.items[id];
        if (!wind.has(id) || !it || !Number.isFinite(it.L) || !Number.isFinite(it.s)) return; // an id LossStack does not know is ignored
        s.items[id] = { mode: 'entered', choice: s.items[id].choice, entered: { L: it.L, s: it.s, iav: Number.isFinite(it.iav) ? it.iav : 0 } };
        set.push(id);
        if (D[id].hasIav && !Number.isFinite(it.iav)) noIav.push(id);
      });
      const fleet = typeof o.ratedMWNote === 'string' && /^Mixed fleet/.test(o.ratedMWNote) ? ` (mixed fleet: ${(n * r).toFixed(1)} MW in all)` : '';
      const items = set.length ? `, and ${set.length} loss item${set.length === 1 ? '' : 's'} (${set.join(', ')}) as your own values from its time series` : ', and no loss items: it ran gross energy only';
      // the contract reads an omitted iav as 0; say so, because it narrows the P-values
      const iav = noIav.length ? ` The file gives no year-to-year variability for ${noIav.join(', ')}, so it is 0 there: enter it if you know it.` : '';
      return { state: sanitize(W, s), note: `Loaded from EnergyWakeCalc: gross ${g.toFixed(2)} GWh/yr for ${n} turbines × ${r.toFixed(2)} MW${fleet}${items}. Other items are left as they were.${iav}${clash ? ` The uncertainty files were removed: ${clash}` : ''}` };
    }
    if (o.tool === 'SolarNudge' && o.system && o.base) {
      const s = base; s.tech = 'solar';
      const dc = num(o.system.dc_kwp, 0) / 1000, ac = num(o.system.ac_kw, 0) / 1000;
      const ghi = num(o.data && o.data.annual_ghi_kwhm2, 0), poa = num(o.base.poa_kwhm2, 0);
      if (!(dc > 0 && ghi > 0 && poa > 0)) return { error: 'This SolarNudge file has no DC capacity or irradiation.' };
      Object.assign(s.solar, { dcMWp: dc, acMW: ac > 0 ? ac : dc / 1.3, ghi, poaRatio: poa / ghi, grossMode: 'irradiation' });
      const notes = [`DC ${dc.toFixed(2)} MWp, GHI ${ghi.toFixed(0)} kWh/m², POA/GHI ${(poa / ghi).toFixed(3)}`];
      const clip = num(o.base.clipping_loss_pct, NaN);
      if (Number.isFinite(clip)) {
        const sub = num(o.data && o.data.step_min, 60) < 60;
        s.items.clipping = { mode: 'entered', choice: 0, entered: { L: clip, s: Math.max(0.2, (sub ? 0.25 : 0.5) * clip), iav: 0 } };
        notes.push(`clipping ${clip.toFixed(2)} % from the time series`);
      }
      const soil = num(o.system.soiling_pct, NaN);
      if (Number.isFinite(soil) && soil > 0) {
        s.items.soiling = { mode: 'entered', choice: 0, entered: { L: soil, s: Math.max(0.3, 0.4 * soil), iav: 0 } };
        notes.push(`soiling ${soil.toFixed(1)} %`);
      }
      return { state: sanitize(W, s), note: 'Loaded from SolarNudge: ' + notes.join(', ') + '.' };
    }
    if (o.schema === 'wind-uncertainty/1' && o.items) {
      const s = base; s.tech = o.tech === 'solar' ? 'solar' : 'wind';
      if (o.tech === 'hybrid') return { error: 'LossStack builds one plant at a time. Open the wind or the solar part of this hybrid in WattOdds and export it separately.' };
      Object.keys(o.items).forEach(id => { if (s.items[id]) s.items[id] = Object.assign({}, s.items[id], o.items[id]); });
      if (o.pv) Object.assign(s.solar, { dcMWp: o.pv.dcMWp, acMW: o.pv.acMW, mount: o.pv.mount, bifacial: o.pv.bifacial, ghi: o.pv.ghi, poaRatio: o.pv.poaRatio, grossMode: 'irradiation' });
      if (o.plant) Object.assign(s.wind, { nTurbines: o.plant.nTurbines, ratedMW: o.plant.ratedMW });
      if (o.meta && o.meta.name) s.name = String(o.meta.name);
      return { state: sanitize(W, s), note: 'Loaded the loss items from the WattOdds project. Set the gross energy: WattOdds computes it from its own wind or irradiance inputs.' };
    }
    return { error: 'LossStack reads its own files, WattOdds projects, WindNudge or SolarNudge JSON, EnergyWakeCalc summaries and uncertainty files. This file is none of those.' };
  }

  /* The speed-to-energy factor that goes to WattOdds: the whole plant's from EnergyWakeCalc, else WindNudge's for one turbine */
  const factorOk = v => typeof v === 'number' && v >= 0.1 && v <= 5;
  function speedFactor(state) {
    if (state.tech !== 'wind') return null;
    const m = state.uncertainty.length ? U.merge(state.uncertainty, state.timeseriesSha256).merged : null, s = m && m.sensitivity;
    if (s) return { value: s.value, tool: s.tool, version: s.version, stage: s.stage };
    return state.nudgeFactor ? { value: state.nudgeFactor, tool: 'WindNudge', stage: 'one_turbine' } : null;
  }

  /* One more uncertainty file on top of those loaded. A file for data already covered replaces the old one. */
  function addUncertainty(W, base, file) {
    if (base.tech !== 'wind') return { error: 'Uncertainty files are for wind plants. Switch to wind first.' };
    const alone = U.merge([file]);
    if (alone.error) return { error: alone.error };
    const same = f => f.producer.tool === file.producer.tool && f.belongs_to.sha256 === file.belongs_to.sha256;
    const files = [...base.uncertainty.filter(f => !same(f)), file];
    const m = U.merge(files, base.timeseriesSha256);
    if (m.error) return { error: `${m.error} Nothing was changed.` };
    const s = sanitize(W, Object.assign({}, base, { uncertainty: files })), one = alone.merged;
    const parts = [];
    if (one.terms.length) parts.push(`${one.terms.length} term${one.terms.length === 1 ? '' : 's'} (${one.terms.map(t => t.id).join(', ')})`);
    if (one.sensitivity) parts.push(`the speed-to-energy factor ${one.sensitivity.value.toFixed(2)}`);
    if (one.not_estimated.length) parts.push(`${one.not_estimated.length} it cannot estimate (${one.not_estimated.map(g => g.id).join(', ')})`);
    return { state: s, note: `Loaded uncertainty from ${file.producer.tool}: ${parts.join('; ')}. It goes to WattOdds with the project; the results here are losses only.${m.merged.notes.length ? ' ' + m.merged.notes.join(' ') : ''}` };
  }

  return { Z, PLEVELS, ORDER, RULES, clipL, num, clamp, defaultState, sanitize, evalItem, describe, compute, cascade, grossOf, capacityOf, pvalues, toWattOdds, fromJson, speedFactor, uncertainty: U, defById, itemsFor };
})();
if (typeof module !== 'undefined') module.exports = LossStack;

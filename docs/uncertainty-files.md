# Uncertainty files

gokaatru, WindWhisper and EnergyWakeCalc can each write one small JSON file with the uncertainties they can support and the ones they cannot. LossStack checks the files, merges them and passes them to WattOdds in the project file. They don't change LossStack's own results, which are losses only. The files are optional.

The checks are in `uncertainty.js`; `tests/fixtures/uncertainty-*.json` are complete examples with made-up values.

```json
{
  "schema": "coderenewables.uncertainty/1",
  "producer": { "tool": "WindWhisper", "version": "0.0.1" },
  "belongs_to": { "file": "timeseries_points.nc", "sha256": "<64 characters>" },
  "made_from": ["<sha256 of each gokaatru long-term file>"],
  "hub_height_m": 120,
  "terms": [
    { "id": "horiz_approp", "value": 2.8, "unit": "pct_wind_speed", "time": "static",
      "basis": "measured", "method": "leave_one_mast_out_rms", "covers": [], "inputs": { "masts": 4 } }
  ],
  "not_estimated": [{ "id": "horiz_inputs", "reason": "no_method" }]
}
```

| Field | Meaning |
| --- | --- |
| `belongs_to` | The data file these values describe: its name without folders, and its hash. For WindWhisper this is the time series EnergyWakeCalc reads. |
| `made_from` | Hashes of **every** file upstream of that data file, direct or not. gokaatru leaves it out. |
| `terms[].id` | A WattOdds item name that is not a loss. The list is `TERMS` in `uncertainty.js`. |
| `terms[].value` | One standard deviation in percent, 0 to 50. |
| `terms[].unit`, `time` | Fixed for each term: `pct_wind_speed` or `pct_energy`, `static` or `annual`. |
| `terms[].basis` | `measured`, `calculated`, `documented`, `analyst` or `assumed`. |
| `terms[].method`, `not_estimated[].reason` | Short codes: lower-case letters, digits and `_`. |
| `terms[].covers` | Items this value already includes. WattOdds leaves them out. |
| `terms[].inputs` | The numbers behind the value. Numbers, true or false, null or short codes only. |
| `sensitivity` | EnergyWakeCalc only: `{ "value", "stage", "step_pct" }`, the % change in energy for a 1 % change in wind speed. `stage` is `gross` or `net_after_time_series`. |

There is no date, site name, coordinate or free text. Unknown fields are refused, so none can slip in.

## Rules

1. **A term counts once.** The same term from two tools, or a term another one covers, is refused.
2. **Files belong to one run.** A file from another run is refused by its hashes: against the other files, and against the wind time series named in EnergyWakeCalc's `summary.json`. If there is nothing to compare, LossStack says so.
3. **Bad values stop the import.** Nothing is repaired, and what was loaded before stays.
4. **Several masts are averaged.** Load one gokaatru file per mast. Each term is the plain average of the masts' values. It is not divided by √masts, which treats their errors as fully related: the cautious choice. The basis is the weakest of the masts'. A term missing at one mast is not used at all, because an average over the others would hide the gap.
5. **Gaps stay visible.** WattOdds uses its starting value for anything not given and lists it as an item without evidence.

6. **The whole plant's factor wins.** EnergyWakeCalc's speed-to-energy factor is used before WindNudge's, whichever was loaded last, because WindNudge models one turbine without wakes. The project names the source in `energy.sensFrom`.

## Loading them

- **Page:** *Load JSON files* takes several files at once; if one is refused, none is loaded. Loading an EnergyWakeCalc summary from another run removes the files and says so.
- **Command line:** `node cli.js summary.json --uncertainty mast1.json --uncertainty mast2.json --out results.json --wattodds project.json`

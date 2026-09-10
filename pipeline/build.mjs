#!/usr/bin/env node
// pipeline/build.mjs
//
// Turns the raw BACI trade CSVs (data/raw/{HS92,HS96,...}/BACI_HS*_Y*.csv)
// into small per-country JSON summaries (build/countries/{ISO3}.json) that
// the web app fetches on demand when a country is clicked.
//
// Usage: node pipeline/build.mjs
//
// Design notes worth knowing before touching this file:
//  - BACI ships each HS revision (HS92, HS96, HS02, ...) as a separate,
//    internally-consistent product-code space. We pick ONE revision
//    folder (HS_REVISION_PREFERENCE above, HS92 preferred — CEPII
//    reclassifies its entire 1995-latest series into HS92 codes, so it's
//    the widest single continuous nomenclature) and use every year found
//    inside it. Revisions are never mixed within one build.
//  - Within that chosen revision, the set of years processed is discovered
//    from whatever BACI_<rev>_Y*.csv files exist on disk, never hardcoded —
//    so dropping more years' files in and re-running is all that's needed.
//  - BACI's own FAQ says the most recent year in any release is provisional
//    (source Comtrade data is pulled in January, before the latest year is
//    fully reported) and gets substantially revised in the next release.
//    We flag whichever year is the max of the discovered files as
//    `provisional: true` for exactly that reason — never hardcode "2024".
//  - "World" totals are accumulated separately for exports and imports
//    (worldExports vs worldImports) rather than assumed equal: a handful of
//    BACI's country codes are aggregate/unallocated entities ("Other Asia,
//    nes", "Europe EFTA, nes", ...) excluded from the partner-level
//    breakdowns (they're not a real country to point the globe at) but
//    still real trade value on whichever side reported it — which makes
//    the two world totals slightly asymmetric.

import { createReadStream, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const RAW_ROOT = path.join(REPO_ROOT, 'data', 'raw');
const OUT_DIR = path.join(REPO_ROOT, 'build');

// BACI is released as several HS-revision folders (HS92, HS96, HS02, HS07,
// HS12, HS17, HS22, ...), each internally consistent but using different
// product codes from the others. Mixing revisions would mean product-code
// breaks mid-series, so we pick ONE revision folder and use it for every
// year it contains rather than stitching revisions together. HS92 is
// preferred when present: CEPII reclassifies the *entire* 1995-latest
// series into HS92-equivalent codes, so it's the widest continuous history
// in one nomenclature. Preference order below falls back to narrower
// revisions if HS92 hasn't been downloaded yet.
const HS_REVISION_PREFERENCE = ['HS92', 'HS96', 'HS02', 'HS07', 'HS12', 'HS17', 'HS22'];

function findRawDir() {
  for (const rev of HS_REVISION_PREFERENCE) {
    const dir = path.join(RAW_ROOT, rev);
    try {
      if (readdirSync(dir).some(f => f.startsWith(`BACI_${rev}_Y`))) return { dir, rev };
    } catch { /* directory doesn't exist yet */ }
  }
  throw new Error(`No BACI data found under ${RAW_ROOT}. Expected a subfolder named one of: ${HS_REVISION_PREFERENCE.join(', ')}.`);
}
const { dir: RAW_DIR, rev: HS_REVISION } = findRawDir();

// ---------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------
const TOP_PARTNERS = 8;      // per direction (export/import), per country
const TOP_PRODUCTS = 6;      // per direction, HS2 chapter grain
const TOP_RCA = 5;           // "specializes in" callout, HS4 grain
const CONCENTRATION_N = 3;   // "top N partners = X% of exports" framing

// Noise floor for RCA: a country's exports of an HS4 heading must clear
// *both* an absolute and a relative bar before it's eligible to be ranked
// by comparative advantage. Without this, a country with $2K of exports in
// some obscure heading where world trade is also ~$2K scores an enormous
// but meaningless RCA.
const RCA_ABS_FLOOR_USD = 5_000_000;
const RCA_REL_FLOOR = 0.001; // 0.1% of the country's total exports

// ---------------------------------------------------------------------
// Small CSV line parser — only needed for the reference files
// (country_codes, product_codes, hs2_labels), which have quoted fields
// with embedded commas ("China, Hong Kong SAR", "Pearls: natural, whether
// or not..."). The trade CSVs themselves are plain numeric columns, so a
// fast hand-rolled split is used directly there instead (see aggregateYear).
// ---------------------------------------------------------------------
function parseCsvLine(line) {
  const fields = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      fields.push(field);
      field = '';
    } else {
      field += c;
    }
  }
  fields.push(field);
  return fields;
}

async function forEachLine(filePath, onLine) {
  const rl = createInterface({ input: createReadStream(filePath, 'utf8'), crlfDelay: Infinity });
  let first = true;
  for await (const line of rl) {
    if (first) { first = false; continue; } // header row
    if (line) onLine(line);
  }
}

// ---------------------------------------------------------------------
// Reference data: country codes, HS2 chapter labels (curated), HS4
// heading labels (derived).
// ---------------------------------------------------------------------

// country_codes_V202601.csv ships double-UTF-8-encoded: bytes that should
// decode once to e.g. "ô" (U+00F4) were instead written out as the two
// separate characters "Ã" + "´" and *then* saved as UTF-8, so a normal
// UTF-8 read leaves mojibake — "Côte d'Ivoire" comes out "CÃ´te d'Ivoire"
// (also hits Curaçao, Saint Barthélemy, Türkiye). Re-interpreting the
// already-decoded string as Latin-1 bytes and decoding *those* as UTF-8
// undoes exactly that double-encoding. It's a no-op on plain ASCII names,
// so it's safe to apply unconditionally rather than special-casing the 4
// affected rows.
const fixMojibake = s => Buffer.from(s, 'latin1').toString('utf8');

// BACI code 490 ("Other Asia, nes") is, in practice, Taiwan: Taiwan isn't
// a UN member so it can't report to Comtrade directly, and UN Comtrade's
// long-standing convention is to reconstruct its trade from partner
// countries' mirror reporting under this code. Verified against this
// data — 490's top destinations (China, USA, Hong Kong, Singapore, South
// Korea) and hundred-billion-dollar scale are exactly Taiwan's real trade
// profile — so it's relabeled as Taiwan rather than excluded as an
// aggregate/unallocated entity like the other nes/customs-union codes
// (697, 711). Figures are mirror-derived, not Taiwan's own official
// statistics, and may differ somewhat from them — callers should surface
// that caveat (see TAIWAN_DATA_NOTE) rather than presenting it as an
// ordinary reporting country.
const TAIWAN_CODE = '490';
const TAIWAN_DATA_NOTE =
  "Taiwan does not report trade directly to UN Comtrade (it isn't a UN member); BACI records its trade under \"Other Asia, nes,\" reconstructed from partner countries' mirror reporting. Figures may differ from Taiwan's own official statistics.";

// Hong Kong and Macao are Special Administrative Regions of China, not
// sovereign states — but each is its own customs territory (own customs
// authority and currency, its own WTO membership distinct from mainland
// China's), which is exactly why BACI carries them as separate reporting
// codes with their own totals rather than folding them into China's — the
// same "distinct trade-reporting identity, not sovereignty" principle
// this whole app already uses for Taiwan above. Renamed from BACI's own
// "China, Hong Kong SAR" / "China, Macao SAR" to their common names, each
// carrying a data_note that states the SAR / customs-territory
// relationship plainly rather than presenting them as ordinary sovereign
// countries.
const sarDataNote = name =>
  `${name} is a Special Administrative Region of China, not a sovereign state — but it's its own customs territory (own currency, own trade policy, and a WTO membership separate from mainland China's), which is why it reports its own trade figures here rather than being folded into China's.`;
// Hong Kong's figures carry a second, larger caveat beyond the SAR one:
// CEPII's own BACI methodology paper (Gaulier & Zignago 2010, "BACI:
// International Trade Database at the Product-Level") states that
// re-exportations for Hong Kong (and the US) are dropped in BACI's
// harmonization process — Hong Kong's real bulk as a transshipment hub
// made reconciling those flows against their original source country
// too unreliable otherwise. That's a large exclusion: Hong Kong's own
// government trade statistics count the full value of goods re-exported
// through it and report roughly 4x this data's export total, a
// top-10-ish world rank rather than what's shown here. Verified against
// this data directly, not just the paper's claim — 2024's #1 "export
// partner" here is Vietnam at 14% of the total, which isn't remotely
// true of Hong Kong's actual trade profile and is exactly what
// re-export-stripped bilateral residue would look like.
const HK_DATA_NOTE = sarDataNote('Hong Kong') +
  " BACI also drops Hong Kong's re-export flows entirely as part of its harmonization methodology (source: CEPII's BACI methodology paper) — Hong Kong's own government statistics count those at full value and report a much larger total and a top-10 world rank, versus what's shown here.";
const SAR_CODES = {
  '344': { name: 'Hong Kong', dataNote: HK_DATA_NOTE },
  '446': { name: 'Macao', dataNote: sarDataNote('Macao') },
};

// Reference filenames carry a data-vintage version tag (V202601, ...) that
// changes with every CEPII release; match by prefix instead of pinning it.
function findRefFile(prefix) {
  const f = readdirSync(RAW_DIR).find(f => f.startsWith(prefix));
  if (!f) throw new Error(`No file starting with "${prefix}" found in ${RAW_DIR}`);
  return path.join(RAW_DIR, f);
}

async function loadCountryMap() {
  const map = new Map();       // numeric code (string) -> {name, iso2, iso3}
  const excluded = [];         // aggregate/unallocated entities, kept for meta.json
  await forEachLine(findRefFile('country_codes_V'), line => {
    const [code, rawName, iso2, iso3] = parseCsvLine(line);
    const name = fixMojibake(rawName);
    if (code === TAIWAN_CODE) {
      map.set(code, { name: 'Taiwan', iso2: 'TW', iso3: 'TWN', dataNote: TAIWAN_DATA_NOTE });
      return;
    }
    if (SAR_CODES[code]) {
      map.set(code, { name: SAR_CODES[code].name, iso2, iso3, dataNote: SAR_CODES[code].dataNote });
      return;
    }
    // The remaining aggregate/unallocated entities ("Europe EFTA, nes",
    // "Southern African Customs Union (...1999)") don't correspond to one
    // identifiable country the way 490 does — their ISO3 stand-in contains
    // a digit (R20, ZA1) instead of being a proper alpha-3 code. They still
    // carry real trade value (folded into totals, not partner breakdowns —
    // see the header note), just never become a clickable globe country.
    if (!iso3 || /\d/.test(iso3)) {
      excluded.push({ code, name });
      return;
    }
    map.set(code, { name, iso2, iso3 });
  });
  return { map, excluded };
}

async function loadHs2Labels() {
  const map = new Map(); // '01' -> { official_title, short_label }
  await forEachLine(path.join(__dirname, 'hs2_labels.csv'), line => {
    const [chapter, official_title, short_label] = parseCsvLine(line);
    map.set(chapter, { official_title, short_label });
  });
  return map;
}

// HS4 labels aren't hand-curated (unlike the 90 HS2 chapters) — with
// ~1,200 headings that's not a reasonable amount to curate by hand, and
// this callout only ever surfaces a handful of a country's top RCA
// products, not every heading. Instead: BACI's HS6 descriptions follow a
// "{shared heading-level term}: {specific detail}" convention (e.g.
// "Ferro-alloys: ferro-manganese, containing..."), so the text before the
// first colon is a decent proxy for the heading's own name. Falls back to
// the full description (trimmed) for the minority of headings that don't
// split that way (e.g. "840110,Nuclear reactors").
//
// That proxy isn't unique, though: ~500 of the 1,230 HS4 headings share
// their colon-prefix with at least one other heading (e.g. HS4 0302/0304/
// 0305 — fresh fish, fish fillets, and cured fish — all reduce to plain
// "Fish"), which shows up as visibly identical chips in the RCA callout
// when two of a country's top entries collide. Any heading whose naive
// label isn't unique gets a qualifier appended from the first clause after
// its own colon (e.g. "Fish, fresh or chilled" vs "Fish, livers"),
// resolving the visible duplication even though — same caveat as the
// no-colon fallback above — that clause comes from just the first HS6
// seen, not necessarily the heading's most representative one.
async function loadHs4Labels() {
  const firstDescription = new Map(); // '7202' -> first HS6 description seen
  await forEachLine(findRefFile(`product_codes_${HS_REVISION}_V`), line => {
    const [code, description] = parseCsvLine(line);
    const hs4 = code.slice(0, 4);
    if (firstDescription.has(hs4)) return; // first HS6 seen per heading wins (file is in ascending code order)
    firstDescription.set(hs4, description);
  });

  const prefixOf = description => {
    const colon = description.indexOf(':');
    return (colon === -1 ? description : description.slice(0, colon)).trim();
  };
  const prefixCounts = new Map();
  for (const description of firstDescription.values()) {
    const prefix = prefixOf(description);
    prefixCounts.set(prefix, (prefixCounts.get(prefix) || 0) + 1);
  }

  const map = new Map(); // '7202' -> 'Ferro-alloys'
  for (const [hs4, description] of firstDescription) {
    const prefix = prefixOf(description);
    let label = prefix;
    if (prefixCounts.get(prefix) > 1) {
      const colon = description.indexOf(':');
      const rest = colon === -1 ? '' : description.slice(colon + 1).trim();
      const qualifierEnd = rest.search(/[,;(]/);
      const qualifier = (qualifierEnd === -1 ? rest : rest.slice(0, qualifierEnd)).trim();
      if (qualifier) label = `${prefix}, ${qualifier}`;
    }
    map.set(hs4, label);
  }
  return map;
}

function discoverYearFiles() {
  const re = new RegExp(`^BACI_${HS_REVISION}_Y(\\d{4})_.*\\.csv$`);
  return readdirSync(RAW_DIR)
    .map(f => { const m = f.match(re); return m ? { year: Number(m[1]), file: f } : null; })
    .filter(Boolean)
    .sort((a, b) => a.year - b.year);
}

// ---------------------------------------------------------------------
// Single streaming pass per year file. Computes every raw aggregate the
// rest of the pipeline needs from that year's ~11M rows in one read.
// ---------------------------------------------------------------------
async function aggregateYear(file, countryMap) {
  const exportTotal = new Map();     // i -> value (kUSD)
  const importTotal = new Map();     // j -> value
  const partner = new Map();         // "i|j" -> value
  const prodHS2Export = new Map();   // "i|hs2" -> value
  const prodHS2Import = new Map();   // "j|hs2" -> value
  const prodHS4Export = new Map();   // "i|hs4" -> value
  const prodHS4Import = new Map();   // "j|hs4" -> value
  const worldHS4Export = new Map();  // hs4 -> value (world exports)
  const worldHS4Import = new Map();  // hs4 -> value (world imports)
  let worldExports = 0;
  let worldImports = 0;

  const add = (map, key, v) => map.set(key, (map.get(key) || 0) + v);

  await forEachLine(path.join(RAW_DIR, file), line => {
    // t,i,j,k,v,q — no quoting in this file, plain comma-splitting is safe
    // and much faster than the quote-aware parser above. We never even
    // look at t's value (only its comma position) since the year is
    // already known from the filename.
    const c1 = line.indexOf(',');
    const c2 = line.indexOf(',', c1 + 1);
    const c3 = line.indexOf(',', c2 + 1);
    const c4 = line.indexOf(',', c3 + 1);
    const c5 = line.indexOf(',', c4 + 1);
    const i = line.slice(c1 + 1, c2);
    const j = line.slice(c2 + 1, c3);
    const k = line.slice(c3 + 1, c4);
    const v = parseFloat(c5 === -1 ? line.slice(c4 + 1) : line.slice(c4 + 1, c5));
    if (i === j || !Number.isFinite(v) || v <= 0) return;

    const iValid = countryMap.has(i);
    const jValid = countryMap.has(j);
    const hs2 = k.slice(0, 2);
    const hs4 = k.slice(0, 4);

    if (iValid) {
      add(exportTotal, i, v);
      add(prodHS2Export, `${i}|${hs2}`, v);
      add(prodHS4Export, `${i}|${hs4}`, v);
      add(worldHS4Export, hs4, v);
      worldExports += v;
    }
    if (jValid) {
      add(importTotal, j, v);
      add(prodHS2Import, `${j}|${hs2}`, v);
      add(prodHS4Import, `${j}|${hs4}`, v);
      add(worldHS4Import, hs4, v);
      worldImports += v;
    }
    if (iValid && jValid) {
      add(partner, `${i}|${j}`, v);
    }
  });

  return { exportTotal, importTotal, partner, prodHS2Export, prodHS2Import, prodHS4Export, prodHS4Import, worldHS4Export, worldHS4Import, worldExports, worldImports };
}

// ---------------------------------------------------------------------
// Turns one year's raw aggregates into the per-country data the UI
// actually renders. Pure computation, no I/O.
// ---------------------------------------------------------------------
function computeYear(provisional, agg, countryMap, hs2Labels, hs4Labels) {
  const { exportTotal, importTotal, partner, prodHS2Export, prodHS2Import, prodHS4Export, prodHS4Import, worldHS4Export, worldHS4Import, worldExports, worldImports } = agg;

  // World rank: every country with any exports/imports that year, sorted desc.
  const rankOf = entries => {
    const order = [...entries].sort((a, b) => b[1] - a[1]);
    const m = new Map();
    order.forEach(([code], idx) => m.set(code, idx + 1));
    return m;
  };
  const worldRankExports = rankOf(exportTotal);
  const worldRankImports = rankOf(importTotal);

  // Bilateral partner lists, grouped by each side, sorted desc by value.
  // byExporter.get(i) = [{partner: j, value}, ...] sorted desc — i's export destinations.
  // byImporter.get(j) = [{partner: i, value}, ...] sorted desc — j's import origins.
  const byExporter = new Map();
  const byImporter = new Map();
  for (const [key, value] of partner) {
    const sep = key.indexOf('|');
    const i = key.slice(0, sep);
    const j = key.slice(sep + 1);
    if (!byExporter.has(i)) byExporter.set(i, []);
    byExporter.get(i).push({ partner: j, value });
    if (!byImporter.has(j)) byImporter.set(j, []);
    byImporter.get(j).push({ partner: i, value });
  }
  for (const arr of byExporter.values()) arr.sort((a, b) => b.value - a.value);
  for (const arr of byImporter.values()) arr.sort((a, b) => b.value - a.value);

  // O(1) reciprocal-rank lookups: exportRankOf.get(i).get(j) = j's position
  // among i's export destinations; importRankOf.get(j).get(i) = i's
  // position among j's import origins. Built from the *full* sorted lists
  // above, not just the top-8 slice shipped for display — a partner can be
  // e.g. only the US's #2 destination while the US is its #47 source, and
  // that #47 still has to be answerable.
  const rankLookup = grouped => {
    const m = new Map();
    for (const [code, arr] of grouped) {
      const inner = new Map();
      arr.forEach((entry, idx) => inner.set(entry.partner, idx + 1));
      m.set(code, inner);
    }
    return m;
  };
  const exportRankOf = rankLookup(byExporter);
  const importRankOf = rankLookup(byImporter);

  // Product breakdowns, grouped per country, sorted desc. Shared helper
  // for both the HS2 (export/import bars) and HS4 (RCA candidates) tables.
  const groupByCountry = raw => {
    const m = new Map();
    for (const [key, value] of raw) {
      const sep = key.indexOf('|');
      const code = key.slice(0, sep);
      const bucket = key.slice(sep + 1);
      if (!m.has(code)) m.set(code, []);
      m.get(code).push({ bucket, value });
    }
    for (const arr of m.values()) arr.sort((a, b) => b.value - a.value);
    return m;
  };
  const exportProductsByCountry = groupByCountry(prodHS2Export);
  const importProductsByCountry = groupByCountry(prodHS2Import);
  const hs4ExportByCountry = groupByCountry(prodHS4Export);
  const hs4ImportByCountry = groupByCountry(prodHS4Import);

  const toUsd = v => Math.round(v * 1000); // BACI values are in thousand USD

  const result = new Map(); // iso3 -> { name, data }
  const countries = new Set([...exportTotal.keys(), ...importTotal.keys()]);

  for (const code of countries) {
    const info = countryMap.get(code);
    const exports = exportTotal.get(code) || 0;
    const imports = importTotal.get(code) || 0;

    const partnerEntry = (partnerCode, value, reciprocalRank, total) => {
      const p = countryMap.get(partnerCode);
      return {
        iso3: p.iso3,
        name: p.name,
        value_usd: toUsd(value),
        share: total ? value / total : 0,
        their_rank_of_us: reciprocalRank ?? null,
      };
    };

    const exportPartners = (byExporter.get(code) || []).slice(0, TOP_PARTNERS)
      .map(e => partnerEntry(e.partner, e.value, importRankOf.get(e.partner)?.get(code), exports));
    const importPartners = (byImporter.get(code) || []).slice(0, TOP_PARTNERS)
      .map(e => partnerEntry(e.partner, e.value, exportRankOf.get(e.partner)?.get(code), imports));

    const top3ExportShare = (byExporter.get(code) || []).slice(0, CONCENTRATION_N)
      .reduce((s, e) => s + e.value, 0) / (exports || 1);
    const top3ImportShare = (byImporter.get(code) || []).slice(0, CONCENTRATION_N)
      .reduce((s, e) => s + e.value, 0) / (imports || 1);

    const productEntry = total => e => ({
      hs2: e.bucket,
      label: hs2Labels.get(e.bucket)?.short_label || e.bucket,
      value_usd: toUsd(e.value),
      share: total ? e.value / total : 0,
    });
    const exportProducts = (exportProductsByCountry.get(code) || []).slice(0, TOP_PRODUCTS).map(productEntry(exports));
    const importProducts = (importProductsByCountry.get(code) || []).slice(0, TOP_PRODUCTS).map(productEntry(imports));

    // Revealed comparative advantage, HS4 grain, noise-floored (see
    // RCA_ABS_FLOOR_USD / RCA_REL_FLOOR above). Same formula on the import
    // side: which products a country pulls in at a far higher share of its
    // own imports than that product's share of world imports.
    const exportFloor = Math.max(RCA_ABS_FLOOR_USD / 1000, exports * RCA_REL_FLOOR); // kUSD units
    const importFloor = Math.max(RCA_ABS_FLOOR_USD / 1000, imports * RCA_REL_FLOOR);
    const rcaList = (byCountry, total, world, worldTotal, floor) => (byCountry.get(code) || [])
      .filter(e => e.value >= floor)
      .map(e => {
        const countryShare = total ? e.value / total : 0;
        const worldShare = worldTotal ? (world.get(e.bucket) || 0) / worldTotal : 0;
        return {
          hs4: e.bucket,
          label: hs4Labels.get(e.bucket) || e.bucket,
          rca: worldShare ? countryShare / worldShare : 0,
          value_usd: toUsd(e.value),
        };
      })
      .sort((a, b) => b.rca - a.rca)
      .slice(0, TOP_RCA)
      .map(e => ({ ...e, rca: Math.round(e.rca * 100) / 100 }));
    const specializesIn = rcaList(hs4ExportByCountry, exports, worldHS4Export, worldExports, exportFloor);
    const distinctiveImports = rcaList(hs4ImportByCountry, imports, worldHS4Import, worldImports, importFloor);

    result.set(info.iso3, {
      name: info.name,
      dataNote: info.dataNote || null,
      data: {
        provisional,
        exports_usd: toUsd(exports),
        imports_usd: toUsd(imports),
        balance_usd: toUsd(exports - imports),
        rank_exports: worldRankExports.get(code) ?? null,
        rank_imports: worldRankImports.get(code) ?? null,
        world_share_exports: worldExports ? exports / worldExports : 0,
        world_share_imports: worldImports ? imports / worldImports : 0,
        top_export_partners: exportPartners,
        top_import_partners: importPartners,
        top_export_products: exportProducts,
        top_import_products: importProducts,
        specializes_in: specializesIn,
        distinctive_imports: distinctiveImports,
        concentration: { export_partner_top3_share: top3ExportShare, import_partner_top3_share: top3ImportShare },
      },
    });
  }
  return result;
}

// ---------------------------------------------------------------------
async function main() {
  console.log('Loading reference data...');
  const [{ map: countryMap, excluded }, hs2Labels, hs4Labels] = await Promise.all([
    loadCountryMap(), loadHs2Labels(), loadHs4Labels(),
  ]);
  console.log(`  ${countryMap.size} countries, ${excluded.length} aggregate/unallocated entities excluded from partner breakdowns`);

  const yearFiles = discoverYearFiles();
  if (yearFiles.length === 0) throw new Error(`No BACI_${HS_REVISION}_Y*.csv files found in ${RAW_DIR}`);
  const maxYear = Math.max(...yearFiles.map(y => y.year));
  console.log(`Using ${HS_REVISION} revision. Found ${yearFiles.length} year(s): ${yearFiles.map(y => y.year).join(', ')} (${maxYear} flagged provisional)`);

  const perCountry = new Map(); // iso3 -> { name, years: { [year]: {...} } }

  for (const { year, file } of yearFiles) {
    console.log(`Processing ${year} (${file})...`);
    const t0 = Date.now();
    const agg = await aggregateYear(file, countryMap);
    console.log(`  aggregated in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    const yearData = computeYear(year === maxYear, agg, countryMap, hs2Labels, hs4Labels);
    for (const [iso3, { name, dataNote, data }] of yearData) {
      if (!perCountry.has(iso3)) perCountry.set(iso3, { name, dataNote, years: {} });
      perCountry.get(iso3).years[year] = data;
    }
  }

  mkdirSync(path.join(OUT_DIR, 'countries'), { recursive: true });
  const bundle = {};
  for (const [iso3, { name, dataNote, years }] of perCountry) {
    const record = { iso3, name, years };
    if (dataNote) record.data_note = dataNote;
    // Two forms of the same data, for two different ways of running the
    // app: individual files for a server-hosted setup that can afford to
    // fetch one country at a time (relevant once 30 years of history
    // makes "load everything up front" too big), and — what web/index.html
    // actually uses today — one bundle below assigned to a global, loaded
    // via a plain <script> tag rather than fetch(). fetch()/XHR against
    // file:// URLs is blocked by Chrome's local-file CORS rules, which is
    // exactly the case someone just double-clicking index.html from
    // Finder hits; a <script src> tag isn't subject to that restriction.
    writeFileSync(path.join(OUT_DIR, 'countries', `${iso3}.json`), JSON.stringify(record));
    bundle[iso3] = record;
  }
  writeFileSync(path.join(OUT_DIR, 'trade-data.js'), `window.TRADE_DATA = ${JSON.stringify(bundle)};\n`);

  writeFileSync(path.join(OUT_DIR, 'meta.json'), JSON.stringify({
    generated_at: new Date().toISOString(),
    years: yearFiles.map(y => y.year),
    provisional_year: maxYear,
    country_count: perCountry.size,
    excluded_entities: excluded,
  }, null, 2));

  console.log(`\nWrote ${perCountry.size} country files + meta.json to ${OUT_DIR}`);
}

main().catch(err => { console.error(err); process.exit(1); });

/* nls-driver-scrape — builds/refreshes the per-driver NLS/VLN database that
 * driver.html reads, straight from the official result PDFs.
 *
 * HISTORICAL BACKFILL (2026-09-22): the result-archive page
 * (result-archives/?jahr=<year>) goes back to 2010 (VLN era; renamed NLS in
 * 2020) with the SAME <date>r.pdf URL pattern as the current season, but the
 * PDF's own internal field order changed between the 2021 and 2022 seasons:
 *   - 2022+ ("modern"): Pl Nr Kl  Fahrzeug/Bewerber/Sponsor  Lizenznummer ...
 *     — vehicle model sits right after the class. parseResults() below.
 *   - 2010-2021 ("legacy"): Pl Nr Kl [rating] [B|S] Team, then "F Name, Ort"
 *     per driver, THEN the vehicle model, THEN one license token per driver.
 *     parseResultsLegacy() below — same output shape, ported+verified locally
 *     against real 2010/2011/2013/2016/2019/2021 result PDFs (unpdf, node)
 *     before deploy; ~2-4% of cars per race fail to parse cleanly (typos in
 *     the source PDF itself, e.g. "Ranault"/"Hyndai", or a driver whose
 *     foreign license simply isn't printed) and are skipped/left with a null
 *     field rather than guessed — consistent with this scraper's existing
 *     best-effort philosophy (never block a whole race on one bad row).
 *   ingestRace() tries the modern parser first and falls back to the legacy
 *   one only when the modern parse yields implausibly few rows, so no
 *   hardcoded year cutoff is needed and a future format change degrades
 *   gracefully instead of breaking.
 *   Backfill is triggered per-year (POST {backfillYear:2015}), NOT by
 *   widening the normal calendar scan: discoverHistoricalRounds() reads the
 *   archive page for that one year and reuses the same incremental
 *   skip-already-ingested + newest-first logic, so a CPU-budget cutoff mid-year
 *   just means re-POSTing the same year again.
 *   series is 'VLN' for event_date < 2020-01-01 and 'NLS' from 2020 on —
 *   driver.html already renders any non-'NLS' series as a suffix, so no
 *   frontend change was needed for that part (see seriesFor()).
 * ===========================================================================
 * WHAT IT DOES
 *   1. Discovers every 2026 round from the NLS season calendar page (same page
 *      and same parseCalendar() shape as nls-schedule-scrape), expanding any
 *      "DD.-DD.MM.YYYY" combined row into its individual dates.
 *   2. For each round whose date is <= today, downloads the official race
 *      result PDF  <base>/ergebnisse/<YYYY-MM-DD>r.pdf  (Offizielles Ergebnis
 *      Rennen). Results-only: only that PDF carries finishing positions / laps /
 *      best laps. A round with no results PDF yet is simply skipped this run.
 *   3. Extracts text with `unpdf` (WASM, works in edge runtime — same as
 *      nls-24h-pdf-scrape) and parses it into per-car blocks, then per-driver
 *      rows. Parser verified locally against the real 2026-06-20r.pdf
 *      (79/79 classified cars, 298 driver rows) before deploy.
 *   4. Also best-effort ingests the 24h Nürburgring race, whose result PDF URL
 *      is stored as DATA in stint9_nls_races (series='24h', a row you insert /
 *      update by hand — 24h-rennen.de is Cloudflare-locked so the URL can't be
 *      auto-discovered; see nls-24h-pdf-scrape header for the full rationale).
 *   5. Upserts stint9_nls_races (one row per race) and replaces
 *      stint9_nls_results for each scraped race (delete-by-event_date then
 *      insert, so a re-scan picks up late-published / corrected results).
 *      INCREMENTAL: a round already carrying results is skipped (POST ?force=1
 *      to re-parse it), and rounds are walked newest-first — re-parsing the
 *      whole season every run exhausted the worker CPU budget and dropped the
 *      newest round, which is the one the dashboard is waiting for.
 *      stint9_nls_results also feeds the CHAMPIONSHIP reel through the view
 *      public.stint9_champ_rounds (one row per race+class, finishing order).
 *   6. STARTING GRID (grid mode — POST ?grid=1 / {grid:true}): fetches the
 *      qualifying result PDF <base>/ergebnisse/<YYYY-MM-DD>t.pdf ("Ergebnis
 *      Zeittraining") for each past round and replaces stint9_grid for that
 *      event (parseQuali -> one row per car: grid position, class, best lap).
 *      Runs as its OWN pass, not inside the default race run: parsing three PDFs
 *      per round in a single invocation exceeds the edge worker's compute budget
 *      (WORKER_RESOURCE_LIMIT), so grids get a separate lightweight pass (own
 *      cron) that touches only t.pdf. Independent of the race PDF too — quali is
 *      published before the race runs — so the dashboard's start-grid sidebar
 *      (index.html buildStartGrid) has data in LIVE on race day (POST
 *      {grid:true,date}) and in SIM for every archived date. Replaces the former
 *      hardcoded REAL_QUALI array. ?date=YYYY-MM-DD scopes either mode.
 *
 * PER-DRIVER BEST LAP: the race result sheet lists only the CAR's fastest lap,
 * but the separate "Lap by Lap" chart (<date>rl.pdf) tags every lap with the
 * on-track driver's number, so parseLapChart() recovers each driver's own best
 * lap and set_fastest marks whoever set the car's fastest. If that chart is
 * missing for a round, all co-drivers fall back to the car's fastest lap.
 *
 * WHAT THE PDFs DO *NOT* CONTAIN (documented limits, surfaced on driver.html):
 *   - Driver age / birthdate: never printed anywhere -> no age field.
 *   - Championship points: not printed. pos_class is stored; "points in class"
 *     is derived on the client from a documented class-position scale.
 *
 * SAFETY: never throws the whole run on one bad race; each race is try/caught
 * and logged. A race only replaces its existing rows if the parse yielded at
 * least one driver row. Every run is logged to stint9_nls_scrape_log.
 *
 * Deploy: mcp deploy_edge_function (name nls-driver-scrape, verify_jwt:false).
 * Schedule: pg_cron stint9_nls_driver_autoscan, weekly.
 * ===========================================================================
 */
import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { getDocumentProxy, extractText } from 'npm:unpdf';

const SB_URL = Deno.env.get('SUPABASE_URL')!;
const SB_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CALENDAR_URL_BASE = 'https://www.nuerburgring-langstrecken-serie.de/language/de/termine-adac-ravenol-nuerburgring-langstrecken-serie-';
const PDF_BASE = 'https://www.nuerburgring-langstrecken-serie.de/wp-content/uploads/ergebnisse';
const ARCHIVE_URL = 'https://www.nuerburgring-langstrecken-serie.de/language/en/result-archives/';
const EARLIEST_ARCHIVE_YEAR = 2010; // the archive page's own year selector starts here

function seriesFor(eventDate: string): string {
  return eventDate < '2020-01-01' ? 'VLN' : 'NLS';
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
};

/* ---------- calendar discovery (mirrors nls-schedule-scrape) ---------- */
type RoundRef = { eventDate: string; roundNo: string; title: string };
function parseCalendar(html: string): RoundRef[] {
  const out: RoundRef[] = [];
  const trRe = /<tr>([\s\S]*?)<\/tr>/g;
  let m: RegExpExecArray | null;
  while ((m = trRe.exec(html))) {
    const block = m[1];
    const am = block.match(/<a href="[^"]+"[^>]*>\s*NLS(\d+)\s*:\s*([^<]*)</);
    if (!am) continue;
    const roundNo = am[1], title = am[2].trim();
    // single date  "20.06.2026"
    const single = block.match(/<td>\s*(\d{2})\.(\d{2})\.(\d{4})\s*<\/td>/);
    // combined range "18.-19.04.2026" (double-header / special weekend)
    const range = block.match(/<td>\s*(\d{2})\.-(\d{2})\.(\d{2})\.(\d{4})\s*<\/td>/);
    if (range) {
      const [, d1, d2, mo, y] = range;
      for (const d of [d1, d2]) out.push({ eventDate: `${y}-${mo}-${d}`, roundNo, title });
    } else if (single) {
      out.push({ eventDate: `${single[3]}-${single[2]}-${single[1]}`, roundNo, title });
    }
  }
  return out;
}

// Prefer this year's calendar page; fall back to last year while the new
// season page is not published yet (2027 URL 404s as of 2026-12-30).
async function fetchSeasonCalendarHtml(): Promise<string> {
  const year = new Date().getUTCFullYear();
  let last = 'calendar fetch failed';
  for (const y of [year, year - 1]) {
    const url = `${CALENDAR_URL_BASE}${y}/`;
    const res = await fetch(url);
    if (!res.ok) { last = `calendar fetch ${url} ${res.status}`; continue; }
    const html = await res.text();
    if (parseCalendar(html).length) return html;
    last = `calendar parse empty ${url}`;
  }
  throw new Error(last);
}

/* ---------- nationality maps ---------- */
// German country name (as printed in the "Ort" column for foreign drivers) -> ISO-2.
const COUNTRIES: Record<string, string> = {
  'Schweiz': 'CH', 'Niederlande': 'NL', 'Vereinigtes Königreich': 'GB', 'Südafrika': 'ZA',
  'Irland': 'IE', 'Bulgarien': 'BG', 'Armenien': 'AM', 'Türkei': 'TR', 'Slowakei': 'SK',
  'Japan': 'JP', 'Luxemburg': 'LU', 'Norwegen': 'NO', 'Frankreich': 'FR', 'Südkorea': 'KR',
  'Vereinigte Arabische Emirate': 'AE', 'Dänemark': 'DK', 'Chile': 'CL', 'Vereinigte Staaten': 'US',
  'Argentinien': 'AR', 'Italien': 'IT', 'Kirgisistan': 'KG', 'Tschechien': 'CZ', 'Israel': 'IL',
  'Belgien': 'BE', 'Österreich': 'AT', 'Spanien': 'ES', 'Portugal': 'PT', 'Schweden': 'SE',
  'Finnland': 'FI', 'Polen': 'PL', 'Ungarn': 'HU', 'Kroatien': 'HR', 'Griechenland': 'GR',
  'Estland': 'EE', 'Litauen': 'LT', 'Lettland': 'LV', 'Rumänien': 'RO', 'Monaco': 'MC',
  'Liechtenstein': 'LI', 'Ecuador': 'EC', 'Brasilien': 'BR', 'Kanada': 'CA', 'Australien': 'AU',
  'Neuseeland': 'NZ', 'China': 'CN', 'Katar': 'QA', 'Saudi-Arabien': 'SA', 'Mexiko': 'MX',
  'Thailand': 'TH', 'Slowenien': 'SI', 'Indien': 'IN', 'Russland': 'RU', 'Ukraine': 'UA',
  'Deutschland': 'DE', 'Andorra': 'AD', 'Malta': 'MT', 'Zypern': 'CY', 'Island': 'IS',
  'Hongkong': 'HK', 'Singapur': 'SG', 'Indonesien': 'ID', 'Philippinen': 'PH', 'Venezuela': 'VE',
  'Uruguay': 'UY', 'Kolumbien': 'CO', 'Norwegia': 'NO',
  // legacy (pre-2022) PDFs use these German exonyms instead:
  'Großbritannien': 'GB', 'USA': 'US',
};
// license prefix (2 letters before the first '-') -> ISO-2, fallback nationality source.
const LIC_PREFIX: Record<string, string> = {
  DE: 'DE', NL: 'NL', GB: 'GB', CH: 'CH', FR: 'FR', IT: 'IT', BE: 'BE', AT: 'AT', ES: 'ES',
  NO: 'NO', SE: 'SE', DK: 'DK', FI: 'FI', PL: 'PL', CZ: 'CZ', SK: 'SK', HU: 'HU', LU: 'LU',
  IE: 'IE', PT: 'PT', ZA: 'ZA', JP: 'JP', KR: 'KR', US: 'US', CA: 'CA', AU: 'AU', AR: 'AR',
  BR: 'BR', CL: 'CL', MC: 'MC', TR: 'TR', BG: 'BG', HR: 'HR', RO: 'RO', GR: 'GR', LI: 'LI',
  LT: 'LT', LV: 'LV', EE: 'EE', IL: 'IL', AE: 'AE', QA: 'QA', SA: 'SA', CN: 'CN', MX: 'MX',
  EC: 'EC', KG: 'KG', AM: 'AM', IN: 'IN', SG: 'SG', HK: 'HK',
};

/* ---------- car manufacturers (start of the "Fahrzeug" field) ---------- */
// Multi-word first so the alternation prefers the longer name. Both Title and
// UPPER/lower cases are generated (PDFs mix e.g. "Audi" and "AUDI").
const MANU_BASE = [
  'Mercedes-AMG', 'Aston Martin', 'Porsche', 'BMW', 'Mercedes', 'Audi', 'McLaren', 'Ferrari',
  'Mitsubishi', 'Toyota', 'Cupra', 'Hyundai', 'Renault', 'Ford', 'Lamborghini', 'Honda', 'KTM',
  'Opel', 'MINI', 'Mini', 'Alpine', 'Nissan', 'Lexus', 'Bentley', 'Chevrolet', 'Corvette',
  'Ginetta', 'Seat', 'Volkswagen', 'VW', 'Subaru', 'Dacia', 'Ligier', 'Donkervoort', 'Peugeot',
  'Skoda', 'Lada', 'MARC', 'Glickenhaus', 'Wolf',
  // additional marques seen in pre-2022 (VLN-era) result PDFs:
  'Fiat', 'Lotus', 'Radical', 'Praga', 'Dodge', 'Viper', 'Marcos', 'Saab', 'Cadillac',
  'Wiesmann', 'Artega', 'Chrysler', 'Mazda', 'Citroen', 'Citroën',
];
const MANU_ALL = [...new Set(MANU_BASE.flatMap((x) => [x, x.toUpperCase(), x.toLowerCase()]))];
const MANU_ALT = MANU_ALL.map((m) => m.replace(/-/g, '\\-')).join('|');
// legacy parser variant: old PDFs sometimes wrap "Mercedes-AMG" as "Mercedes- AMG"
// across a line break, so hyphens/spaces in a marque name are interchangeable.
const MANU_ALT_LEGACY = MANU_ALL.map((m) => m.replace(/[-\s]/g, '[-\\s]?')).join('|');
// header: [pos] carNo CLASS(no comma/colon/period) MANUFACTURER model... laps totaltime
const HDR = new RegExp(
  '(?<![A-Za-z0-9&/\\-])(?:(\\d{1,3}) )?(\\d{1,3}) ([A-Z][^,:.]{0,18}?) (' + MANU_ALT +
    ')((?: [^,:.]{1,20}){0,6}?) (\\d{1,3}) (\\d{1,2}:\\d{2}(?::\\d{2})?\\.\\d{3})(?=\\s)',
  'g',
);

const RATINGS = new Set(['AM', 'PRO', 'PRO-AM', 'PRO/AM', 'SILVER', 'GOLD', 'PLATINUM', 'BRONZE']);

function timeToMs(t: string | null): number | null {
  if (!t) return null;
  const mm = t.match(/(?:(\d+):)?(\d{1,2}):(\d{2})\.(\d{3})/);
  if (!mm) return null;
  const h = +(mm[1] || 0), mi = +mm[2], s = +mm[3], ms = +mm[4];
  const total = (h * 3600 + mi * 60 + s) * 1000 + ms;
  return total > 0 ? total : null;
}

function isLicToken(t: string): boolean {
  return /\d/.test(t) || /^[A-Z]{1,3}-/.test(t);
}

// Trim a captured driver "name" down to the trailing name tokens: cut off
// everything up to and including the last token that is clearly NOT part of a
// personal name — a digit/quote/&/colon-bearing token (leaked team, speed,
// license, sponsor) or a driver-rating token (PRO / AM / PRO-AM ...).
function cleanName(s: string): string {
  s = (s || '').trim();
  const toks = s.split(/\s+/);
  let last = -1;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    const bare = t.replace(/[.,]/g, '');
    if (/[0-9"&:]/.test(t) || RATINGS.has(bare) || bare === 'S' || bare === 'B') last = i;
  }
  let name = (last >= 0 ? toks.slice(last + 1) : toks).join(' ');
  name = name.replace(/^['"]|['"]$/g, '').replace(/\*+$/, '').trim();
  return name;
}

function foldKey(name: string): string {
  return name.toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // strip diacritics
    .replace(/['".,*]/g, '').replace(/\s+/g, ' ').trim();
}

type ParsedDriver = { name: string; ort: string; nationality: string | null; license: string | null };
// Parse the driver zone "Name, Ort License [RATING] Name, Ort License ..." into drivers.
function parseDrivers(zone: string): ParsedDriver[] {
  const parts = zone.split(', ');
  if (parts.length < 2) return [];
  const drivers: ParsedDriver[] = [];
  let curName = parts[0];
  for (let i = 1; i < parts.length; i++) {
    const toks = parts[i].trim().split(/\s+/);
    let li = -1;
    for (let j = 0; j < toks.length; j++) if (isLicToken(toks[j])) { li = j; break; }
    let ort: string, license: string | null = null, nextName = '';
    if (li < 0) { ort = parts[i].trim(); } else {
      ort = toks.slice(0, li).join(' ');
      let j = li;
      const lic: string[] = [];
      // consume license token(s): licenses can be split by spaces, contain & / *DSQ
      while (j < toks.length && (isLicToken(toks[j]) || toks[j].startsWith('*') || /^[0-9]/.test(toks[j]))) {
        lic.push(toks[j]); j++;
      }
      license = lic.join(' ').replace(/\*+DSQ/gi, '').trim() || null;
      let rest = toks.slice(j);
      while (rest.length && RATINGS.has(rest[0].replace(/[.,]/g, ''))) rest = rest.slice(1);
      nextName = rest.join(' ');
    }
    ort = ort.replace(/,?\s*\*+DSQ$/i, '').replace(/,$/, '').trim();
    const licPrefix = license ? (license.match(/^([A-Z]{2})-/)?.[1] ?? '') : '';
    const nationality: string | null =
      COUNTRIES[ort] || (licPrefix && LIC_PREFIX[licPrefix]) || (ort ? 'DE' : null);
    const name = cleanName(curName);
    if (name) drivers.push({ name, ort, nationality, license });
    curName = nextName;
  }
  return drivers;
}

type ResultRow = {
  event_date: string; car_no: number; class: string; rating: string | null; class_full: string;
  team: string | null; car_model: string; driver_key: string; driver_name: string;
  nationality: string | null; license_no: string | null;
  pos_overall: number | null; pos_class: number | null; laps: number | null;
  best_lap_ms: number | null; set_fastest: boolean | null; status: string;
};

// Lap-by-lap chart (<date>rl.pdf) -> per car, per driver-NUMBER, that driver's
// fastest lap (ms). The chart tags every lap with the on-track driver's number
// in parentheses, e.g. "8:04.370 5(1)" = lap 5 by driver 1. Driver numbers are
// assigned in the same order drivers are printed on the result sheet, so number
// N maps to the Nth driver of that car as parseResults lists them. This is what
// lets each co-driver get their OWN best lap instead of sharing the car's.
export function parseLapChart(raw: string): Record<string, Record<string, number>> {
  const text = raw
    .replace(/No Entrant Driver/g, ' | ') // per-page column header -> block boundary
    .replace(/Datenservice:[\s\S]*?(?:Rheinbrohl|Meckenheim)/g, ' ')
    .replace(/\s+/g, ' ').trim();
  // a car block starts at a boundary, then carNo, then non-lap text up to the first "(1)"
  const HDR = /(?:^|\)|\|)\s*(\d{1,3})\s+(?:(?!\d{1,2}:\d{2}\.\d{3})[^|])*?\(1\)/g;
  const heads: { carNo: string; idx: number }[] = [];
  let m: RegExpExecArray | null;
  while ((m = HDR.exec(text))) heads.push({ carNo: m[1], idx: m.index });
  const LAP = /(\d{1,2}:\d{2}\.\d{3}) (?:\d+|pit)\((\d+)\)/g;
  const byCar: Record<string, Record<string, number>> = {};
  for (let i = 0; i < heads.length; i++) {
    const seg = text.slice(heads[i].idx, i + 1 < heads.length ? heads[i + 1].idx : text.length);
    const acc = (byCar[heads[i].carNo] ??= {});
    let mm: RegExpExecArray | null;
    LAP.lastIndex = 0;
    while ((mm = LAP.exec(seg))) {
      const ms = timeToMs(mm[1]); const dn = mm[2];
      if (ms != null && (acc[dn] == null || ms < acc[dn])) acc[dn] = ms;
    }
  }
  return byCar;
}

// Split "SP9 PRO-AM" -> base "SP9" + rating "PRO-AM"; leave "CUP2"/"BMW M2" as base, rating null.
function splitClass(cls: string): { base: string; rating: string | null } {
  const m = cls.match(/^(.*?)\s+(PRO-AM|PRO\/AM|PRO|AM|SILVER|GOLD|PLATINUM|BRONZE)$/i);
  if (m) return { base: m[1].trim(), rating: m[2].toUpperCase().replace('/', '-') };
  return { base: cls.trim(), rating: null };
}

function cleanText(raw: string): string {
  return raw
    // Whole repeating page header/footer block: from the page title number
    // ("1. ADAC Eifel Trophy" / "2. Adenauer ADAC ...") through the column
    // header that always ends "...Gesamt Schnitt Rd." (also strips the first
    // page's header). Event-title-agnostic.
    .replace(/\d+\.\s+[A-ZÄÖÜ][\s\S]*?Fahrer, Ort Strafzeit Intervall Gesamt Schnitt Rd\./g, ' ')
    // any stray leftover footer/header fragments
    .replace(/Datenservice:[\s\S]*?(?:Rheinbrohl|Meckenheim)/g, ' ')
    .replace(/Seite \d+ \/ Gedruckt[\s\S]*?\d+:\d+/g, ' ')
    .replace(/nicht gestartet : \d+/g, ' ')
    // standalone status words that would otherwise glue onto a car number/class
    .replace(/\b(?:DNC|DNS|DNF)\b/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

// Parse an Ergebnis PDF's text into result rows for one event. When a parsed
// lap chart (lapMap) is supplied, each driver gets their own best lap; otherwise
// every co-driver falls back to the car's single published fastest lap.
export function parseResults(rawText: string, eventDate: string, lapMap?: Record<string, Record<string, number>>): ResultRow[] {
  const text = cleanText(rawText);
  type Head = { idx: number; tsEnd: number; pos: number | null; carNo: number; cls: string; model: string; laps: number };
  const heads: Head[] = [];
  let m: RegExpExecArray | null;
  HDR.lastIndex = 0;
  while ((m = HDR.exec(text))) {
    heads.push({
      idx: m.index, tsEnd: m.index + m[0].length,
      pos: m[1] ? +m[1] : null, carNo: +m[2],
      cls: m[3].trim(), model: (m[4] + m[5]).trim(), laps: +m[6],
    });
  }
  const rows: ResultRow[] = [];
  for (let k = 0; k < heads.length; k++) {
    const h = heads[k];
    const blockEnd = k + 1 < heads.length ? heads[k + 1].idx : text.length;
    const after = text.slice(h.tsEnd, blockEnd);
    const fl = after.match(/(\d{1,2}:\d{2}\.\d{3})/);
    const best = fl ? timeToMs(fl[1]) : null;
    // team: "B:Team lic" or sponsor-only "S:..."; first driver comes after.
    const teamM = after.match(/B:([^,]+?)\s+(?:[A-Z0-9][^\s]*\d[^\s]*|\d[^\s]*)\s/);
    const team = teamM ? teamM[1].trim() : null;
    // driver zone starts at first "Word, Cap"
    const dm = after.match(/([A-ZÀ-Þ'"][^,]{1,45}), [A-ZÀ-Þ"']/);
    const drivers = dm ? parseDrivers(after.slice(dm.index)) : [];
    const { base, rating } = splitClass(h.cls);
    const status = /\*+DSQ/i.test(after) ? 'dsq' : (h.pos !== null ? 'classified' : 'dnf');
    const carLaps = lapMap ? lapMap[String(h.carNo)] : undefined;
    const carMin = carLaps ? Math.min(...Object.values(carLaps)) : null;
    drivers.forEach((d, di) => {
      const driverLap = carLaps ? carLaps[String(di + 1)] : undefined; // driver number = list order
      const bestLap = driverLap != null ? driverLap : best;            // fall back to car fastest
      const setFastest = (carLaps && driverLap != null) ? (driverLap === carMin) : null;
      rows.push({
        event_date: eventDate, car_no: h.carNo, class: base, rating: rating, class_full: h.cls,
        team, car_model: h.model, driver_key: foldKey(d.name), driver_name: d.name,
        nationality: d.nationality, license_no: d.license,
        pos_overall: h.pos, pos_class: null, laps: h.laps, best_lap_ms: bestLap, set_fastest: setFastest, status,
      });
    });
  }
  rankPosClass(rows);
  return rows;
}

// pos_class: rank classified cars within their base class by pos_overall.
// Shared by parseResults and parseResultsLegacy — mutates rows in place.
function rankPosClass(rows: ResultRow[]): void {
  const byClass: Record<string, { car_no: number; pos: number }[]> = {};
  const seen = new Set<string>();
  for (const r of rows) {
    if (r.pos_overall == null) continue;
    const key = r.class + '|' + r.car_no;
    if (seen.has(key)) continue;
    seen.add(key);
    (byClass[r.class] ??= []).push({ car_no: r.car_no, pos: r.pos_overall });
  }
  const classRank: Record<string, Record<number, number>> = {};
  for (const [cls, arr] of Object.entries(byClass)) {
    arr.sort((a, b) => a.pos - b.pos);
    classRank[cls] = {};
    arr.forEach((e, i) => { classRank[cls][e.car_no] = i + 1; });
  }
  for (const r of rows) {
    if (r.pos_overall != null) r.pos_class = classRank[r.class]?.[r.car_no] ?? null;
  }
}

/* ---------- legacy (2010-2021 VLN/NLS) result-PDF layout ----------
 * Field order: <pos> <car> <class>[ rating] <B|S marker> <team>, then one
 * "F Lastname Firstname, City" line per driver, THEN the vehicle model, THEN
 * one license token per driver (same order as the drivers), THEN
 * "<laps> <h:mm:ss.mmm total>", then avg speed / gap / interval / fastest lap
 * / fastest-lap avg / fastest lap number (we only need the one m:ss.mmm token
 * among those, which is unambiguous by colon count against the total time).
 * See this file's header comment for how ingestRace() picks this parser. */
function cleanTextLegacy(raw: string): string {
  return raw
    .replace(/(?:Ergebnis Rennen\s*(?:\(NEU\))?\s*)?\d+\.\s+[A-ZÄÖÜ][^(]*?\(\d{2}\.\d{2}\.\d{4}\)/g, ' ')
    .replace(/Gestartet:\s*\d+\s*Gewertet:\s*\d+\s*Nicht gewertet:\s*\d+(?:\s*Nicht gestartet:\s*\d+)?/g, ' ')
    .replace(/Pl\. Nr\. Kl\. Sponsor[\s\S]*?in\s*Rd\.®?/g, ' ')
    .replace(/LANGSTRECKEN SERIE/g, ' ')
    .replace(/\s+/g, ' ').trim();
}
const RATING_WORDS_LEGACY = ['Pro-Am', 'Pro\\/Am', 'Silver', 'Gold', 'Platinum', 'Bronze', 'Pro', 'Am'];
const HDR_OLD = new RegExp(
  '(?<![\\w.])(\\d{1,3}) (\\d{1,3}) ([A-Z][A-Za-z0-9]{0,9})(?: (' + RATING_WORDS_LEGACY.join('|') + '))? ([A-Z]) (?=[A-ZÀ-Ü0-9])',
  'g',
);
export function parseResultsLegacy(rawText: string, eventDate: string): ResultRow[] {
  const text = cleanTextLegacy(rawText);
  type HeadOld = { idx: number; tsEnd: number; pos: number; carNo: number; cls: string; rating: string | null };
  const heads: HeadOld[] = [];
  let m: RegExpExecArray | null;
  HDR_OLD.lastIndex = 0;
  while ((m = HDR_OLD.exec(text))) {
    heads.push({ idx: m.index, tsEnd: m.index + m[0].length, pos: +m[1], carNo: +m[2], cls: m[3], rating: m[4] || null });
  }
  const rows: ResultRow[] = [];
  const manuRe = new RegExp('\\b(' + MANU_ALT_LEGACY + ')\\b');
  for (let k = 0; k < heads.length; k++) {
    const h = heads[k];
    const blockEnd = k + 1 < heads.length ? heads[k + 1].idx : text.length;
    const after = text.slice(h.tsEnd, blockEnd);
    // split on standalone "F " driver markers (a lone "F" token before a
    // capitalized surname — always present, one per driver, in this era).
    const parts = after.split(/(?:^|\s)F(?= [A-ZÀ-Þ])/);
    const team = (parts[0] || '').trim();
    const driverChunks = parts.slice(1).map((s) => s.trim()).filter(Boolean);
    if (!driverChunks.length) continue;
    // last chunk = "Lastname Firstname, City <vehicle model junk...>" — cut
    // the city off where the vehicle manufacturer starts.
    const lastChunk = driverChunks[driverChunks.length - 1];
    const manuM = lastChunk.match(manuRe);
    let lastDriverPart = lastChunk, tail = '';
    if (manuM) { lastDriverPart = lastChunk.slice(0, manuM.index).trim(); tail = lastChunk.slice(manuM.index); }
    driverChunks[driverChunks.length - 1] = lastDriverPart;
    const parsed = driverChunks.map((c) => {
      const dsq = /\*+DSQ/i.test(c);
      c = c.replace(/\*+DSQ/gi, '').trim();
      const cm = c.match(/^(.*?),\s*(.*)$/);
      return { name: (cm ? cm[1] : c).trim(), ort: (cm ? cm[2] : '').trim(), dsq };
    }).filter((d) => d.name);
    if (!parsed.length) continue;
    // tail: <vehicle model...> <license1..N> <laps> <h:mm:ss.mmm> ...
    const totalTimeM = tail.match(/(\d{1,3})\s+(\d{1,2}:\d{2}:\d{2}\.\d{3})/);
    const laps = totalTimeM ? +totalTimeM[1] : null;
    const preTotal = totalTimeM ? tail.slice(0, totalTimeM.index) : tail;
    const postTotal = totalTimeM ? tail.slice((totalTimeM.index ?? 0) + totalTimeM[0].length) : '';
    const licTokens = preTotal.match(/\b[A-Z][A-Z0-9]{0,3}[\dA-Z][\w-]{2,}\b/g) || [];
    const licenses = licTokens.slice(Math.max(0, licTokens.length - parsed.length));
    let model = preTotal;
    if (licenses.length) {
      const firstLicIdx = preTotal.indexOf(licenses[0]);
      if (firstLicIdx > 0) model = preTotal.slice(0, firstLicIdx);
    }
    model = model.replace(/[\s-]+$/, '').trim();
    const flM = postTotal.match(/(\d{1,2}:\d{2}\.\d{3})/);
    const best = flM ? timeToMs(flM[1]) : null;
    const dsqAny = parsed.some((d) => d.dsq) || /\*+DSQ/.test(after);
    const status = dsqAny ? 'dsq' : (h.pos ? 'classified' : 'dnf');
    const { base, rating } = splitClass(h.cls + (h.rating ? ' ' + h.rating : ''));
    parsed.forEach((d, i) => {
      const license = licenses[i] || null;
      const licPrefix = license ? (license.match(/^([A-Z]{2})/)?.[1] ?? '') : '';
      const nationality: string | null =
        COUNTRIES[d.ort] || (licPrefix && LIC_PREFIX[licPrefix]) || (d.ort ? 'DE' : null);
      rows.push({
        event_date: eventDate, car_no: h.carNo, class: base, rating: rating,
        class_full: h.cls + (h.rating ? ' ' + h.rating : ''),
        team: team || null, car_model: model, driver_key: foldKey(d.name), driver_name: d.name,
        nationality, license_no: license,
        pos_overall: h.pos || null, pos_class: null, laps, best_lap_ms: best, set_fastest: null, status,
      });
    });
  }
  rankPosClass(rows);
  return rows;
}

/* ---------- historical result-archive page (?jahr=<year>) ----------
 * Row shape (verified 2010-2025): <tr><td>DD.MM.YYYY<br>Title</td><td>links…
 * incl. a ".../ergebnisse/<date>r.pdf" Race link when results are published
 * </td></tr>. No round number is printed here (unlike the live calendar
 * page's "NLSn:" prefix), so roundNo is left blank for backfilled rounds. */
function parseArchiveYear(html: string): RoundRef[] {
  const out: RoundRef[] = [];
  const trRe = /<tr>([\s\S]*?)<\/tr>/g;
  let m: RegExpExecArray | null;
  while ((m = trRe.exec(html))) {
    const block = m[1];
    const dm = block.match(/<td>\s*(\d{2})\.(\d{2})\.(\d{4})\s*<br\s*\/?>([^<]*)<\/td>/i);
    if (!dm) continue;
    const [, d, mo, y, title] = dm;
    if (!block.includes(`${y}-${mo}-${d}r.pdf`)) continue; // no race PDF published for this round
    out.push({ eventDate: `${y}-${mo}-${d}`, roundNo: '', title: title.trim() });
  }
  return out;
}

/* ---------- qualifying (Zeittraining) -> starting grid ---------- */
type GridRow = {
  event_date: string; car_no: number; class: string;
  pos_overall: number; pos_class: number | null; best_lap_ms: number | null;
};
// A quali car header, time-anchored: <pos> <carNo> <class+vehicle…> <Rd>
// <Bestzeit m:ss.mmm> <avg-speed>. Unlike HDR this needs NO known manufacturer,
// so it also catches cars HDR misses — an exotic marque not in MANU_ALL
// (e.g. "BITTER Corsa"), or a model with a "." ("VW Golf 8.5 GTI"). The
// m:ss.mmm Bestzeit is the anchor: only real car rows carry one (a quali block
// has no per-driver lap times), so no false positives from headers/driver zones.
const QHDR = /(?<![\w&/-])(\d{1,3}) (\d{1,3}) ([A-Z][^]*?) (\d{1,3}) (\d{1,2}:\d{2}(?::\d{2})?\.\d{3}) \d{1,3}\.\d{3}(?=\s)/g;
// Class guess for the loose pass: the label before the vehicle manufacturer,
// else the leading two tokens. Informational only — the dashboard re-derives a
// car's class + class-position from its own class map by car number.
function looseClass(mid: string): string {
  const cut = mid.search(new RegExp(' (?:' + MANU_ALT + ') '));
  const head = (cut > 0 ? mid.slice(0, cut) : mid).trim();
  return head || mid.trim().split(/\s+/).slice(0, 2).join(' ');
}

// Parse an "Ergebnis Zeittraining" PDF (<date>t.pdf) into one grid row per car.
// Pass A uses the shared HDR (accurate class label for the ~98% of cars with a
// known manufacturer); pass B uses QHDR to add any car HDR missed. Both take the
// Bestzeit straight from the header match. pos_class is ranked within the class
// label, matching how the old REAL_QUALI table was keyed; car_no + pos_overall
// are the fields the dashboard actually orders the grid by.
export function parseQuali(rawText: string, eventDate: string): GridRow[] {
  const text = cleanText(rawText);
  const byCar = new Map<number, { pos: number; cls: string; best: number | null }>();
  let m: RegExpExecArray | null;
  HDR.lastIndex = 0;
  while ((m = HDR.exec(text))) {
    const pos = m[1] ? +m[1] : null;        // no Pl. => not classified => no grid slot
    if (pos == null) continue;
    const carNo = +m[2];
    if (byCar.has(carNo)) continue;          // page headers repeat; first (real) hit wins
    byCar.set(carNo, { pos, cls: m[3].trim(), best: timeToMs(m[7]) });
  }
  QHDR.lastIndex = 0;
  while ((m = QHDR.exec(text))) {
    const carNo = +m[2];
    if (byCar.has(carNo)) continue;          // HDR (precise class) already has it
    byCar.set(carNo, { pos: +m[1], cls: looseClass(m[3]), best: timeToMs(m[5]) });
  }
  const rows: GridRow[] = [...byCar.entries()].map(([car_no, v]) => ({
    event_date: eventDate, car_no, class: v.cls, pos_overall: v.pos, pos_class: null, best_lap_ms: v.best,
  }));
  // pos_class: rank cars within their (full-label) class by grid position.
  const byClass: Record<string, GridRow[]> = {};
  for (const r of rows) (byClass[r.class] ??= []).push(r);
  for (const arr of Object.values(byClass)) {
    arr.sort((a, b) => a.pos_overall - b.pos_overall);
    arr.forEach((r, i) => { r.pos_class = i + 1; });
  }
  return rows.sort((a, b) => a.pos_overall - b.pos_overall);
}

/* ---------- Supabase REST helpers ---------- */
async function sbFetch(path: string, init: RequestInit) {
  return fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
}

async function upsertRace(race: Record<string, unknown>) {
  const res = await sbFetch('stint9_nls_races?on_conflict=event_date', {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify([race]),
  });
  if (!res.ok) throw new Error(`upsertRace ${race.event_date}: ${res.status} ${(await res.text()).slice(0, 200)}`);
}

async function replaceResults(eventDate: string, rows: ResultRow[]) {
  if (!rows.length) return 0;
  const del = await sbFetch(`stint9_nls_results?event_date=eq.${eventDate}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
  if (!del.ok) throw new Error(`delete ${eventDate}: ${del.status}`);
  // chunked insert to stay well under payload limits
  for (let i = 0; i < rows.length; i += 500) {
    const res = await sbFetch('stint9_nls_results', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(rows.slice(i, i + 500)) });
    if (!res.ok) throw new Error(`insert ${eventDate}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  }
  return rows.length;
}

async function replaceGrid(eventDate: string, rows: GridRow[]) {
  if (!rows.length) return 0;
  const del = await sbFetch(`stint9_grid?event_date=eq.${eventDate}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
  if (!del.ok) throw new Error(`grid delete ${eventDate}: ${del.status}`);
  const res = await sbFetch('stint9_grid', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(rows) });
  if (!res.ok) throw new Error(`grid insert ${eventDate}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return rows.length;
}

async function logRun(ok: boolean, racesChecked: number, detail: unknown) {
  try {
    const res = await sbFetch('stint9_nls_scrape_log', { method: 'POST', headers: { Prefer: 'return=minimal' }, body: JSON.stringify([{ ok, races_checked: racesChecked, detail }]) });
    if (!res.ok) console.error('logRun failed:', res.status, await res.text());
  } catch (e) { console.error('logRun threw:', e); }
}

async function fetchPdfText(url: string): Promise<string | null> {
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 stint9-dash' } });
  if (!res.ok) return null;
  const buf = new Uint8Array(await res.arrayBuffer());
  const pdf = await getDocumentProxy(buf);
  const { text } = await extractText(pdf, { mergePages: true });
  return text;
}

// Ingest one race's official result PDF by (eventDate, series). Results-only:
// stats require finishing positions / laps / best laps, which only the Ergebnis
// PDF carries (the Starterliste entry-list PDF uses a different layout and has
// no results, so it is referenced but not parsed). Returns a log record.
async function ingestRace(eventDate: string, roundNo: string, title: string, series: string, explicitUrl?: string) {
  const resultsUrl = explicitUrl ?? `${PDF_BASE}/${eventDate}r.pdf`;
  const entryUrl = `${PDF_BASE}/${eventDate}s.pdf`;
  const text = await fetchPdfText(resultsUrl);
  if (!text) return { eventDate, series, status: 'no_results_pdf' };
  // Best-effort lap-by-lap chart for per-driver best laps (NLS only; the 24h
  // explicit-URL path has no known rl.pdf). A missing/bad chart just falls back
  // to the car's fastest lap for every co-driver. Pre-2022 (legacy layout)
  // rounds never published this chart, so skip the extra fetch there.
  let lapMap: Record<string, Record<string, number>> | undefined;
  if (!explicitUrl && eventDate >= '2022-01-01') {
    try { const lt = await fetchPdfText(`${PDF_BASE}/${eventDate}rl.pdf`); if (lt) lapMap = parseLapChart(lt); }
    catch (_) { /* ignore, fall back */ }
  }
  let rows = parseResults(text, eventDate, lapMap);
  let format = 'modern';
  // The 2010-2021 PDFs order their fields differently and the modern regex
  // barely matches them (near-zero rows); fall back to the legacy parser
  // rather than hardcoding a year cutoff, so a future format change degrades
  // the same way instead of silently losing a season.
  if (rows.length < 20) {
    const legacyRows = parseResultsLegacy(text, eventDate);
    if (legacyRows.length > rows.length) { rows = legacyRows; format = 'legacy'; }
  }
  if (!rows.length) return { eventDate, series, status: 'parsed_zero' };
  // Same (car_no, driver_key) can appear twice in one PDF (e.g. a driver swap
  // sheet re-listing a name, or two identically-folded names on one car) and
  // the table's unique constraint rejects the whole insert batch on that —
  // dedupe defensively rather than lose an otherwise-good race over one row.
  const seenKey = new Set<string>();
  rows = rows.filter((r) => {
    const k = r.car_no + '|' + r.driver_key;
    if (seenKey.has(k)) return false;
    seenKey.add(k);
    return true;
  });
  // Sanity gate: a well-formed NLS result parses to ~2-4 drivers per car and a
  // healthy set of classified cars. A divergent layout (e.g. the 24h-Qualifiers
  // template) parses to a few "cars" swallowing hundreds of "drivers" — skip it
  // rather than pollute the DB. (Documented limit; such a race stays unlisted.)
  const carCount = new Set(rows.map((r) => `${r.car_no}`)).size;
  const perCar = rows.length / Math.max(1, carCount);
  if (carCount < 5 || perCar > 6) {
    return { eventDate, series, status: 'unparseable_format', carCount, driverRows: rows.length };
  }
  const written = await replaceResults(eventDate, rows);
  await upsertRace({
    event_date: eventDate, round_no: roundNo || null, title: title || null, series: series || seriesFor(eventDate),
    results_url: resultsUrl, entrylist_url: entryUrl,
    has_results: true, driver_rows: written, scraped_at: new Date().toISOString(),
  });
  const drivers = new Set(rows.map((r) => r.driver_key)).size;
  return { eventDate, series, status: 'ok', driverRows: written, drivers, cars: carCount, format };
}

// Ingest one round's qualifying grid from <date>t.pdf into stint9_grid. Runs
// independently of the race result: quali is published (Sat) before the race
// PDF exists, so this is NOT gated behind ingestRace's r.pdf. A missing t.pdf
// (quali not run yet) just skips the round this run. Returns a log record.
async function ingestGrid(eventDate: string) {
  const url = `${PDF_BASE}/${eventDate}t.pdf`;
  const text = await fetchPdfText(url);
  if (!text) return { eventDate, kind: 'grid', status: 'no_quali_pdf' };
  const rows = parseQuali(text, eventDate);
  // Sanity gate mirroring ingestRace: a real NLS grid has dozens of cars; a
  // divergent layout that yields almost nothing is skipped, not written.
  if (rows.length < 5) return { eventDate, kind: 'grid', status: 'unparseable_or_empty', cars: rows.length };
  const written = await replaceGrid(eventDate, rows);
  return { eventDate, kind: 'grid', status: 'ok', cars: written };
}

if (import.meta.main) Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: CORS });
  // Optional scoping (query string or JSON body):
  //   grid=1 / {grid:true}   -> ingest ONLY the qualifying grids (one t.pdf per
  //                             round), not the race results. Much lighter than
  //                             the default run: parsing r.pdf + rl.pdf + t.pdf
  //                             for every round in one invocation exceeds the
  //                             edge worker's compute budget, so grids run as
  //                             their own pass (own cron; also the LIVE race-day
  //                             trigger). Default run = race results, unchanged.
  //   date=YYYY-MM-DD        -> restrict to that one event.
  //   force=1 / {force:true} -> re-parse rounds that are already ingested
  //                             (default skips them — see the loop below).
  //   backfillYear=YYYY      -> ingest one historical season (2010..2025) from
  //                             the result-archive page instead of the live
  //                             calendar. One year per call by design — walk
  //                             the archive's own years from the caller so a
  //                             CPU-budget cutoff mid-season just means
  //                             re-POSTing the same backfillYear again (same
  //                             newest-first incremental skip as the normal run).
  const url = new URL(req.url);
  let body: Record<string, unknown> = {};
  try { body = await req.json(); } catch { /* no/invalid body */ }
  const wantGrid = url.searchParams.get('grid') === '1' || body.grid === true;
  const onlyDate = url.searchParams.get('date') || (typeof body.date === 'string' ? body.date : null);
  const force = url.searchParams.get('force') === '1' || body.force === true;
  const backfillYearRaw = url.searchParams.get('backfillYear') ?? body.backfillYear;
  const backfillYear = backfillYearRaw != null ? +backfillYearRaw : null;

  const results: unknown[] = [];
  try {
    const today = new Date().toISOString().slice(0, 10);

    // Fast path: a single date's grid needs no calendar scan at all.
    if (wantGrid && onlyDate) {
      try { results.push(await ingestGrid(onlyDate)); }
      catch (e) { results.push({ eventDate: onlyDate, kind: 'grid', status: 'error', error: String(e) }); }
      await logRun(true, results.length, { mode: 'grid', results });
      return Response.json({ ok: true, racesChecked: results.length, results }, { headers: CORS });
    }

    // Fast path: one historical season, sourced from the archive page.
    if (backfillYear) {
      if (backfillYear < EARLIEST_ARCHIVE_YEAR || backfillYear > +today.slice(0, 4)) {
        return Response.json({ ok: false, error: `backfillYear must be ${EARLIEST_ARCHIVE_YEAR}-${today.slice(0, 4)}` }, { status: 400, headers: CORS });
      }
      const done = new Set<string>();
      if (!force) {
        const have = await sbFetch('stint9_nls_races?select=event_date&has_results=is.true&driver_rows=gt.0', { method: 'GET' });
        if (have.ok) ((await have.json()) as { event_date: string }[]).forEach((r) => done.add(r.event_date));
      }
      const archRes = await fetch(`${ARCHIVE_URL}?jahr=${backfillYear}`);
      if (!archRes.ok) throw new Error(`archive fetch ${backfillYear}: ${archRes.status}`);
      const rounds = parseArchiveYear(await archRes.text()).sort((a, b) => (a.eventDate < b.eventDate ? 1 : -1));
      for (const r of rounds) {
        if (r.eventDate > today) continue;
        if (onlyDate && r.eventDate !== onlyDate) continue;
        const series = seriesFor(r.eventDate);
        if (done.has(r.eventDate)) { results.push({ eventDate: r.eventDate, series, status: 'already_ingested' }); continue; }
        try { results.push(await ingestRace(r.eventDate, r.roundNo, r.title, series)); }
        catch (e) { results.push({ eventDate: r.eventDate, series, status: 'error', error: String(e) }); }
      }
      await logRun(true, results.length, { mode: 'backfill', year: backfillYear, results });
      return Response.json({ ok: true, racesChecked: results.length, results }, { headers: CORS });
    }

    /* Rounds whose results are already in the DB. The race pass parses r.pdf +
       rl.pdf per round (~1MB of PDF each), and re-doing every past round on
       every run walks straight into the worker's CPU budget: with four rounds
       raced, the run died after three and the NEWEST one — the only round
       anybody is waiting for — was the one that never landed, leaving the
       championship standings a round behind. Skip what's already ingested
       (force=1 to re-parse, e.g. after a corrected PDF is published), and work
       newest-first so a budget cut-off costs the oldest round, not the newest. */
    const done = new Set<string>();
    if (!force) {
      const have = await sbFetch('stint9_nls_races?select=event_date&has_results=is.true&driver_rows=gt.0', { method: 'GET' });
      if (have.ok) ((await have.json()) as { event_date: string }[]).forEach((r) => done.add(r.event_date));
    }

    // 1) NLS rounds from the calendar
    const rounds = parseCalendar(await fetchSeasonCalendarHtml()).sort((a, b) => (a.eventDate < b.eventDate ? 1 : -1));
    const seen = new Set<string>();
    for (const r of rounds) {
      if (r.eventDate > today) continue;              // not raced yet
      if (seen.has(r.eventDate)) continue;             // de-dupe expanded ranges
      seen.add(r.eventDate);
      if (onlyDate && r.eventDate !== onlyDate) continue;
      if (!wantGrid && done.has(r.eventDate)) { results.push({ eventDate: r.eventDate, series: 'NLS', status: 'already_ingested' }); continue; }
      if (wantGrid) {
        // Grid-only pass: just the qualifying PDF (one fetch/round).
        try { results.push(await ingestGrid(r.eventDate)); }
        catch (e) { results.push({ eventDate: r.eventDate, kind: 'grid', status: 'error', error: String(e) }); }
        continue;
      }
      try { results.push(await ingestRace(r.eventDate, r.roundNo, r.title, 'NLS')); }
      catch (e) { results.push({ eventDate: r.eventDate, series: 'NLS', status: 'error', error: String(e) }); }
    }

    // 2) 24h best-effort: any pre-seeded series='24h' rows carrying an explicit
    // results_url (race-results mode only; the 24h has no NLS-style quali t.pdf).
    if (!wantGrid) {
      const h24 = await sbFetch("stint9_nls_races?series=eq.24h&select=event_date,round_no,title,results_url", { method: 'GET' });
      if (h24.ok) {
        const rows = await h24.json() as { event_date: string; round_no: string; title: string; results_url: string | null }[];
        for (const r of rows) {
          if (!r.results_url || r.event_date > today) continue;
          if (onlyDate && r.event_date !== onlyDate) continue;
          if (done.has(r.event_date)) { results.push({ eventDate: r.event_date, series: '24h', status: 'already_ingested' }); continue; }
          try { results.push(await ingestRace(r.event_date, r.round_no, r.title, '24h', r.results_url)); }
          catch (e) { results.push({ eventDate: r.event_date, series: '24h', status: 'error', error: String(e) }); }
        }
      }
    }

    await logRun(true, results.length, { mode: wantGrid ? 'grid' : 'race', results });
    return Response.json({ ok: true, racesChecked: results.length, results }, { headers: CORS });
  } catch (e) {
    await logRun(false, results.length, { error: String(e), results });
    return Response.json({ ok: false, error: String(e), results }, { status: 500, headers: CORS });
  }
});

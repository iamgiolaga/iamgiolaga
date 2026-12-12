// Generates assets/profile-card-dark.svg and assets/profile-card-light.svg
// from GitHub GraphQL data. Node 20+, built-ins only.
import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TOKEN = process.env.GITHUB_TOKEN;
const LOGIN = process.env.GITHUB_LOGIN || 'iamgiolaga';
// Mirrors github-readme-stats size_weight/count_weight.
function weightFromEnv(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a finite number >= 0, got "${raw}"`);
  return n;
}
const SIZE_WEIGHT = weightFromEnv('SIZE_WEIGHT', 0.01);
const COUNT_WEIGHT = weightFromEnv('COUNT_WEIGHT', 0.99);
// Optional cap on the number of languages shown (unset/empty = unlimited).
function maxLangsFromEnv() {
  const raw = process.env.MAX_LANGS;
  if (raw === undefined || raw.trim() === '') return Infinity;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`MAX_LANGS must be a positive integer, got "${raw}"`);
  return n;
}
const MAX_LANGS = maxLangsFromEnv();
const STAR_ORGS = (process.env.STAR_ORGS || 'partitelle,ceo-of-agents')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);
if (!TOKEN) {
  console.error('GITHUB_TOKEN is required');
  process.exit(1);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function gql(query, variables = {}) {
  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': 'profile-card-generator',
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
  const json = await res.json();
  if (json.errors?.length) throw new Error(`GitHub API error: ${json.errors.map((e) => e.message).join('; ')}`);
  if (!json.data) throw new Error('GitHub API returned no data');
  return json.data;
}

const dayKey = (d) => d.toISOString().slice(0, 10);

function flattenDays(calendar) {
  if (!calendar || !Array.isArray(calendar.weeks)) throw new Error('missing contributionCalendar');
  return calendar.weeks.flatMap((w) => w.contributionDays);
}

async function fetchMain() {
  const data = await gql(
    `query($login:String!){ user(login:$login){ createdAt
      contributionsCollection{ restrictedContributionsCount
        contributionCalendar{ totalContributions weeks{ contributionDays{ date contributionCount } } } } } }`,
    { login: LOGIN },
  );
  const u = data.user;
  if (!u) throw new Error('user not found');
  const cal = u.contributionsCollection.contributionCalendar;
  if (typeof cal.totalContributions !== 'number') throw new Error('missing totalContributions');
  return {
    createdAt: new Date(u.createdAt),
    total: cal.totalContributions,
    restricted: u.contributionsCollection.restrictedContributionsCount,
    days: flattenDays(cal),
  };
}

async function fetchAllDays(createdAt, seedDays) {
  const map = new Map();
  for (const d of seedDays) map.set(d.date, d.contributionCount);
  const now = new Date();
  let from = new Date(Date.UTC(createdAt.getUTCFullYear(), createdAt.getUTCMonth(), createdAt.getUTCDate()));
  while (from < now) {
    let to = new Date(from.getTime() + 364 * 86400000);
    if (to > now) to = now;
    const data = await gql(
      `query($login:String!,$from:DateTime!,$to:DateTime!){ user(login:$login){
        contributionsCollection(from:$from,to:$to){
          contributionCalendar{ weeks{ contributionDays{ date contributionCount } } } } } }`,
      { login: LOGIN, from: from.toISOString(), to: to.toISOString() },
    );
    const cal = data.user?.contributionsCollection?.contributionCalendar;
    for (const d of flattenDays(cal)) map.set(d.date, d.contributionCount);
    from = new Date(to.getTime() + 86400000);
  }
  return map;
}

function streaks(map) {
  const dates = [...map.keys()].sort();
  let longest = 0;
  let run = 0;
  let prev = null;
  for (const date of dates) {
    const c = map.get(date);
    const contiguous = prev !== null && new Date(date) - new Date(prev) === 86400000;
    if (c > 0) run = contiguous && run > 0 ? run + 1 : 1;
    else run = 0;
    if (run > longest) longest = run;
    prev = date;
  }
  // current streak: ending today, or yesterday if today is still 0
  let cur = 0;
  let d = new Date();
  d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  if ((map.get(dayKey(d)) ?? 0) === 0) d = new Date(d.getTime() - 86400000);
  while ((map.get(dayKey(d)) ?? 0) > 0) {
    cur++;
    d = new Date(d.getTime() - 86400000);
  }
  return { current: cur, longest };
}

async function fetchRepos() {
  const repos = [];
  let after = null;
  for (;;) {
    const data = await gql(
      `query($login:String!,$after:String){ user(login:$login){
        repositories(ownerAffiliations:OWNER, privacy:PUBLIC, first:50, after:$after){
          pageInfo{ hasNextPage endCursor }
          nodes{ stargazerCount isFork
            languages(first:20, orderBy:{field:SIZE,direction:DESC}){ edges{ size node{ name } } } } } } }`,
      { login: LOGIN, after },
    );
    const r = data.user?.repositories;
    if (!r) throw new Error('missing repositories');
    repos.push(...r.nodes);
    if (!r.pageInfo.hasNextPage) break;
    after = r.pageInfo.endCursor;
  }
  return repos;
}

async function fetchOrgStars(org) {
  let total = 0;
  let after = null;
  for (;;) {
    const data = await gql(
      `query($login:String!,$after:String){ organization(login:$login){
        repositories(privacy:PUBLIC, first:50, after:$after){
          pageInfo{ hasNextPage endCursor }
          nodes{ name stargazerCount isFork } } } }`,
      { login: org, after },
    );
    const r = data.organization?.repositories;
    if (!r) throw new Error(`organization "${org}" not found or not accessible`);
    for (const n of r.nodes) if (!n.isFork) total += n.stargazerCount ?? 0;
    if (!r.pageInfo.hasNextPage) break;
    after = r.pageInfo.endCursor;
  }
  return total;
}

// largest-remainder rounding to 1 decimal, sum exactly 100.0
function percentages(values) {
  const total = values.reduce((a, b) => a + b, 0);
  const raw = values.map((v) => (v / total) * 1000);
  const floors = raw.map(Math.floor);
  let left = 1000 - floors.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => [r - floors[i], i]).sort((a, b) => b[0] - a[0]);
  for (const [, i] of order) {
    if (left <= 0) break;
    floors[i]++;
    left--;
  }
  return floors.map((f) => f / 10);
}

const fmtInt = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = (d) => `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const r1 = (n) => Math.round(n * 10) / 10;
const num = (n) => String(r1(n));

function segments(pcts) {
  const n = pcts.length;
  const avail = 360 - 2 * (n - 1);
  let w = pcts.map((p) => Math.max(4, (p / 100) * avail));
  const sum = w.reduce((a, b) => a + b, 0);
  if (Math.abs(sum - avail) > 1e-9) {
    const big = w.indexOf(Math.max(...w));
    w[big] -= sum - avail;
  }
  w = w.map(r1);
  const out = [];
  let x = 448;
  w.forEach((wi, i) => {
    if (i === n - 1) wi = r1(808 - x); // end exactly at 808
    out.push({ x: r1(x), w: wi });
    x = r1(x + wi + 2);
  });
  return out;
}

const THEMES = {
  dark: {
    bg: '#121211', fg: '#F2EEE5', mu: '#A39E94', strike: '#FF6A55', line: '#3A3934',
    lang: ['#A6E36B', '#F0B429', '#7B93FF', '#A68CFF'],
    band: ['#A6E36B', '#F0B429', '#7B93FF', '#A68CFF'],
  },
  light: {
    bg: '#F2EEE5', fg: '#121211', mu: '#5C574E', strike: '#B82C1B', line: '#CFC8BA',
    lang: ['#0F3D2E', '#8A6410', '#2445C8', '#4B2FC0'],
    band: ['#0F3D2E', '#F0B429', '#2445C8', '#4B2FC0'],
  },
};

const TIER_OPACITY = [1, 0.6, 0.35];
const CHAR_W = 0.56 * 13; // estimated glyph width at font-size 13

function legendName(name, pct) {
  const pctW = pct.length * CHAR_W;
  const nameW = 168 - 18 - pctW - 12; // name column minus the percentage and a gap
  const est = name.length * CHAR_W;
  if (est <= nameW) return { text: name, textLength: null };
  if (est <= nameW * 1.15) return { text: name, textLength: Math.round(nameW * 10) / 10 };
  const max = Math.max(1, Math.floor(nameW / CHAR_W) - 1);
  return { text: name.slice(0, max).trimEnd() + '…', textLength: null };
}

function render(t, v) {
  const rows = v.langs; // [{name,pct}]
  const n = rows.length;
  const segs = segments(rows.map((r) => r.pct));
  const colorOf = (i) => t.lang[i % 4];
  const opacityOf = (i) => TIER_OPACITY[Math.min(Math.floor(i / 4), 2)];
  const heroSize = v.hero.length > 6 ? 72 : 88;
  const daysLabel = (k) => (k === 1 ? 'day' : 'days');
  const descLangs = rows.map((r) => `${r.name} ${r.pct.toFixed(1)}%`).join(', ');
  const desc = `${v.hero} contributions in the last year. Current streak ${v.current} ${daysLabel(v.current)}, longest streak ${v.longest} ${daysLabel(v.longest)}, ${v.stars} stars on public repos. Languages in public repos: ${descLangs}. Updated ${v.date}.`;

  const legRows = Math.ceil(n / 2);
  const H = legRows <= 5 ? 320 : 320 + 24 * (legRows - 5);
  const lastY = 166 + 24 * (legRows - 1);
  const divY2 = Math.max(266, lastY + 4);

  const bar = segs
    .map((s, i) => `  <rect class="grow d${Math.min(i + 1, 5)}" x="${num(s.x)}" y="124" width="${num(s.w)}" height="10" rx="2" fill="${colorOf(i)}" fill-opacity="${opacityOf(i)}"/>`)
    .join('\n');
  const legend = rows
    .map((r, i) => {
      const col = i < legRows ? 0 : 1;
      const x = col === 0 ? 448 : 640;
      const y = 166 + 24 * (col === 0 ? i : i - legRows);
      const ln = legendName(r.name, `${r.pct.toFixed(1)}%`);
      const fit = ln.textLength ? ` textLength="${ln.textLength}" lengthAdjust="spacingAndGlyphs"` : '';
      return `    <rect x="${x}" y="${y - 9}" width="10" height="10" rx="2" fill="${colorOf(i)}" fill-opacity="${opacityOf(i)}"/>
    <text class="sans fg" x="${x + 18}" y="${y}" font-size="13"${fit}><tspan id="v-lang${i + 1}">${esc(ln.text)}</tspan></text>
    <text class="sans mu num" x="${x + 168}" y="${y}" font-size="13" text-anchor="end"><tspan id="v-pct${i + 1}">${r.pct.toFixed(1)}%</tspan></text>`;
    })
    .join('\n');

  return `<svg xmlns="http://www.w3.org/2000/svg" width="840" height="${H}" viewBox="0 0 840 ${H}" role="img" aria-labelledby="t d">
  <title id="t">Giovanni Laganà on GitHub</title>
  <desc id="d">${esc(desc)}</desc>
  <style>
    .sans{font-family:"Schibsted Grotesk",-apple-system,BlinkMacSystemFont,"Segoe UI","Helvetica Neue",Helvetica,Arial,sans-serif}
    .serif{font-family:"Newsreader","Iowan Old Style","Palatino Linotype",Palatino,Georgia,serif;font-style:italic}
    .fg{fill:${t.fg}}
    .mu{fill:${t.mu}}
    .num{font-variant-numeric:tabular-nums}
    @keyframes rise{from{opacity:0;transform:translateY(6px)}}
    @keyframes grow{from{transform:scaleX(0)}}
    @keyframes draw{from{stroke-dashoffset:56}}
    .rise{animation:rise .5s cubic-bezier(.2,.7,.2,1) both}
    .grow{transform-box:fill-box;transform-origin:0 50%;animation:grow .6s cubic-bezier(.2,.7,.2,1) both}
    .strike{stroke-dasharray:56;animation:draw .45s ease-out both;animation-delay:.5s}
    .d1{animation-delay:.1s}
    .d2{animation-delay:.18s}
    .d3{animation-delay:.26s}
    .d4{animation-delay:.34s}
    .d5{animation-delay:.42s}
    @media (prefers-reduced-motion:reduce){*{animation:none!important}}
  </style>
  <defs>
    <clipPath id="c"><rect width="840" height="${H}" rx="4"/></clipPath>
  </defs>

  <!-- Card background and top colour band (4 project colours) -->
  <g clip-path="url(#c)">
    <rect width="840" height="${H}" fill="${t.bg}"/>
    <rect class="grow d1" x="0" y="0" width="210" height="4" fill="${t.band[0]}"/>
    <rect class="grow d2" x="210" y="0" width="210" height="4" fill="${t.band[1]}"/>
    <rect class="grow d3" x="420" y="0" width="210" height="4" fill="${t.band[2]}"/>
    <rect class="grow d4" x="630" y="0" width="210" height="4" fill="${t.band[3]}"/>
  </g>
  <rect x="0.5" y="0.5" width="839" height="${H - 1}" rx="4" fill="none" stroke="${t.line}"/>

  <!-- Header: name + handle (left), tagline with struck word (right) -->
  <text class="sans fg" x="32" y="48" font-size="16" font-weight="700">Giovanni Laganà<tspan class="mu" font-weight="400" dx="8">@iamgiolaga</tspan></text>
  <text class="sans fg" x="648" y="48" font-size="14" text-anchor="end" textLength="102" lengthAdjust="spacingAndGlyphs">I turn everyday</text>
  <text class="sans mu" x="654" y="48" font-size="14" textLength="52" lengthAdjust="spacingAndGlyphs">friction</text>
  <line class="strike" x1="652" y1="44" x2="708" y2="44" stroke="${t.strike}" stroke-width="2" stroke-linecap="round"/>
  <text class="sans fg" x="712" y="48" font-size="14" textLength="96" lengthAdjust="spacingAndGlyphs">into products.</text>
  <line x1="32" y1="72" x2="808" y2="72" stroke="${t.line}"/>

  <!-- Left: hero number + 3 small stats -->
  <text class="serif fg num rise d1" x="28" y="166" font-size="${heroSize}"><tspan id="v-contrib">${esc(v.hero)}</tspan></text>
  <text class="sans mu rise d2" x="32" y="194" font-size="15">contributions in the last year</text>
  <g class="rise d3">
    <text class="sans fg num" x="32" y="244" font-size="26" font-weight="700"><tspan id="v-streak">${v.current}</tspan><tspan class="mu" font-size="14" font-weight="400" dx="4">${daysLabel(v.current)}</tspan></text>
    <text class="sans mu" x="32" y="266" font-size="12" font-weight="600" letter-spacing="0.96">CURRENT STREAK</text>
    <text class="sans fg num" x="168" y="244" font-size="26" font-weight="700"><tspan id="v-longest">${v.longest}</tspan><tspan class="mu" font-size="14" font-weight="400" dx="4">${daysLabel(v.longest)}</tspan></text>
    <text class="sans mu" x="168" y="266" font-size="12" font-weight="600" letter-spacing="0.96">LONGEST STREAK</text>
    <text class="sans fg num" x="304" y="244" font-size="26" font-weight="700"><tspan id="v-stars">${esc(v.stars)}</tspan></text>
    <text class="sans mu" x="304" y="266" font-size="12" font-weight="600" letter-spacing="0.96">STARS</text>
  </g>

  <line x1="424" y1="96" x2="424" y2="${divY2}" stroke="${t.line}"/>

  <!-- Right: languages, stacked bar + legend -->
  <text class="sans mu" x="448" y="108" font-size="12" font-weight="600" letter-spacing="0.96">LANGUAGES</text>
  <text class="sans mu" x="808" y="108" font-size="12" text-anchor="end">public repos</text>
${bar}
  <g class="rise d3">
${legend}
  </g>

  <!-- Footer: date and source -->
  <text class="sans mu" x="32" y="${H - 22}" font-size="12">Updated <tspan id="v-date">${esc(v.date)}</tspan> · Source: GitHub public data</text>
</svg>
`;
}

async function main() {
  const main = await fetchMain();
  console.error(`restrictedContributionsCount: ${main.restricted}`);
  const all = await fetchAllDays(main.createdAt, main.days);
  const { current, longest } = streaks(all);

  const repos = await fetchRepos();
  const ownStars = repos.reduce((a, r) => a + (r.isFork ? 0 : (r.stargazerCount ?? 0)), 0);
  const orgStars = [];
  for (const org of STAR_ORGS) orgStars.push([org, await fetchOrgStars(org)]);
  const stars = ownStars + orgStars.reduce((a, [, n]) => a + n, 0);
  console.error(`stars: own=${ownStars} ${orgStars.map(([o, n]) => `${o}=${n}`).join(' ')} total=${stars}`);

  // Language ranking mirrors github-readme-stats (score = bytes^size_weight * repos^count_weight).
  // Deliberate difference from upstream: its repo counter is a shared variable (order-dependent bug);
  // we use the true per-language repo count.
  const stat = new Map();
  for (const r of repos) {
    if (r.isFork) continue;
    const seen = new Set();
    for (const e of r.languages?.edges ?? []) {
      const n = e.node.name;
      const s = stat.get(n) ?? { bytes: 0, count: 0 };
      s.bytes += e.size;
      if (!seen.has(n)) { seen.add(n); s.count += 1; }
      stat.set(n, s);
    }
  }
  const sorted = [...stat.entries()]
    .map(([name, s]) => ({ name, bytes: s.bytes, count: s.count, score: s.bytes ** SIZE_WEIGHT * s.count ** COUNT_WEIGHT }))
    .sort((a, b) => b.score - a.score || b.bytes - a.bytes || a.name.localeCompare(b.name));
  if (sorted.length === 0) throw new Error('no languages found');
  console.error(`language weights: SIZE_WEIGHT=${SIZE_WEIGHT} COUNT_WEIGHT=${COUNT_WEIGHT}`);
  for (const l of sorted) console.error(`  ${l.name}: bytes=${l.bytes} count=${l.count} score=${l.score.toFixed(2)}`);
  const shown = sorted.slice(0, MAX_LANGS);
  const pcts = percentages(shown.map((l) => l.score));
  const langs = shown.map((l, i) => ({ name: l.name, pct: pcts[i] }));

  const v = {
    hero: fmtInt(main.total),
    current,
    longest,
    stars: fmtInt(stars),
    date: fmtDate(new Date()),
    langs,
  };

  mkdirSync(path.join(ROOT, 'assets'), { recursive: true });
  const outputs = {};
  for (const name of ['dark', 'light']) outputs[name] = render(THEMES[name], v);
  for (const name of ['dark', 'light']) writeFileSync(path.join(ROOT, 'assets', `profile-card-${name}.svg`), outputs[name]);

  console.log(JSON.stringify({ contributions: main.total, currentStreak: current, longestStreak: longest, stars, languages: langs.map((l) => ({ name: l.name, pct: l.pct })), date: v.date }));
}

main().catch((e) => {
  console.error(`generate-card failed: ${e.message}`);
  process.exit(1);
});

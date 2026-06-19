// debug.js — Polymarket pipeline debugger (efficient — uses title from positions API, no mass GAMMA calls)
// Run: node debug.js
import { getFilteredMarkets, inferCategory } from './polymarket.js';

const DATA_API = 'https://data-api.polymarket.com';
const HEADERS  = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' };

const MAX_FAVORITE_ODDS = -200;
const MAX_PRICE = Math.abs(MAX_FAVORITE_ODDS) / (Math.abs(MAX_FAVORITE_ODDS) + 100);
const SPORTS = new Set(['nfl','nba','mlb','nhl','worldcup','soccer','golf','tennis','mma','ncaa']);

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
function hr() { return '═'.repeat(68); }
function elapsed(start) { return `${((Date.now() - start) / 1000).toFixed(1)}s`; }

async function get(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function toOdds(p) {
  if (p <= 0) return 'n/a';
  const clamped = Math.max(0.001, Math.min(0.999, p));
  return clamped >= 0.5
    ? `-${Math.round((clamped / (1 - clamped)) * 100)}`
    : `+${Math.round(((1 - clamped) / clamped) * 100)}`;
}

// ─────────────────────────────────────────────────────────────
// STEP 1 — Leaderboard
// ─────────────────────────────────────────────────────────────
async function step1() {
  console.log(`\n${hr()}`);
  console.log('STEP 1 — LEADERBOARD');
  console.log(hr());

  const scrape = async (period) => {
    const url  = `https://polymarket.com/leaderboard?period=${period}`;
    const html = await (await fetch(url, { headers: HEADERS })).text();
    return [...new Set((html.match(/0x[a-fA-F0-9]{40}/g) ?? []).map(a => a.toLowerCase()))].slice(0, 100);
  };

  const weekly  = await scrape('weekly');
  await sleep(300);
  const monthly = await scrape('monthly');

  const weeklySet  = new Set(weekly);
  const monthlySet = new Set(monthly);
  const combined   = [...new Set([...weekly, ...monthly])];
  const both       = weekly.filter(w => monthlySet.has(w)).length;

  console.log(`Weekly  (html-scrape): ${weekly.length} wallets`);
  console.log(`Monthly (html-scrape): ${monthly.length} wallets`);
  console.log(`Combined unique      : ${combined.length} wallets  (${both} in both)\n`);

  return { combined, weeklySet, monthlySet };
}

// ─────────────────────────────────────────────────────────────
// STEP 2 — Fetch positions (parallel batches)
// ─────────────────────────────────────────────────────────────
async function step2(wallets, weeklySet, monthlySet) {
  console.log(`\n${hr()}`);
  console.log('STEP 2 — FETCH POSITIONS (parallel batches of 5, 200 ms gap)');
  console.log(hr());

  const BATCH = 5;
  const GAP   = 200;
  const all   = [];
  const start = Date.now();

  for (let i = 0; i < wallets.length; i += BATCH) {
    const batch   = wallets.slice(i, i + BATCH);
    const results = await Promise.all(batch.map(async wallet => {
      try {
        const data = await get(`${DATA_API}/positions?user=${wallet}&limit=500`);
        return (Array.isArray(data) ? data : [])
          .filter(p => p.conditionId && p.outcome)
          .map(p => ({ ...p, wallet, isWeekly: weeklySet.has(wallet), isMonthly: monthlySet.has(wallet) }));
      } catch { return []; }
    }));
    results.forEach(r => all.push(...r));
    process.stdout.write(`\r  Fetched ${all.length} positions from ${Math.min(i + BATCH, wallets.length)} / ${wallets.length} wallets…`);
    if (i + BATCH < wallets.length) await sleep(GAP);
  }
  console.log();

  const withTitle = all.filter(p => p.title);
  const noTitle   = all.filter(p => !p.title);
  console.log(`Positions total    : ${all.length}`);
  console.log(`With title field   : ${withTitle.length}  ← no GAMMA needed`);
  console.log(`Missing title      : ${noTitle.length}   ← would need GAMMA fallback (rare)`);
  console.log(`Fetch time         : ${elapsed(start)}\n`);

  return all;
}

// ─────────────────────────────────────────────────────────────
// STEP 3 — Group, price filter, category breakdown
// ─────────────────────────────────────────────────────────────
function step3(positions) {
  console.log(`\n${hr()}`);
  console.log('STEP 3 — GROUPING & FILTERS');
  console.log(hr());

  // Group by conditionId:outcome
  const map = new Map();
  for (const pos of positions) {
    const key = `${pos.conditionId}:${pos.outcome}`;
    if (!map.has(key)) {
      map.set(key, {
        conditionId: pos.conditionId,
        outcome:     pos.outcome,
        title:       pos.title  ?? '',
        endDate:     pos.endDate ?? null,
        slug:        pos.slug   ?? '',
        traders:     [],
      });
    }
    map.get(key).traders.push({
      wallet:    pos.wallet,
      curPrice:  parseFloat(pos.curPrice ?? 0),
      isWeekly:  pos.isWeekly,
      isMonthly: pos.isMonthly,
    });
  }

  const all  = [...map.values()];
  const has3 = all.filter(g => g.traders.length >= 3);

  const priceOk = has3.filter(g => {
    const prices = g.traders.map(t => t.curPrice).filter(p => p > 0.02);
    if (!prices.length) return false;
    const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
    return avg <= MAX_PRICE;
  });

  console.log(`Unique conditionId:outcome pairs : ${all.length}`);
  console.log(`Groups with 3+ traders           : ${has3.length}`);
  console.log(`After price filter (≤${MAX_PRICE.toFixed(4)})   : ${priceOk.length}`);
  console.log(`GAMMA calls needed               : ${priceOk.filter(g => !g.title).length}  (only groups missing title)\n`);

  // Category breakdown
  console.log('Category breakdown (for groups with 3+ traders, passing price filter):');
  const cats = {};
  let missingTitle = 0;
  for (const g of priceOk) {
    if (!g.title) { missingTitle++; continue; }
    const cat = inferCategory(g.title);
    cats[cat] = (cats[cat] ?? 0) + 1;
  }
  for (const [cat, n] of Object.entries(cats).sort((a, b) => b[1] - a[1])) {
    console.log(`  ${cat.padEnd(14)} ${n}`);
  }
  if (missingTitle) console.log(`  (no title)      ${missingTitle}  ← would use GAMMA fallback`);
  console.log();

  return { allGroups: all, has3, priceOk };
}

// ─────────────────────────────────────────────────────────────
// STEP 4 — Sports markets detail
// ─────────────────────────────────────────────────────────────
function step4(priceOk) {
  console.log(`\n${hr()}`);
  console.log('STEP 4 — TOP SPORTS MARKETS (sorted by trader count)');
  console.log(hr());

  const now    = Date.now();
  const sports = priceOk.filter(g => {
    if (!g.title) return false;
    return SPORTS.has(inferCategory(g.title));
  });

  // End-date filter
  const active = sports.filter(g => {
    if (!g.endDate) return true;
    const suffix = g.endDate.length === 10 ? 'T23:59:59Z' : '';
    return new Date(g.endDate + suffix).getTime() > now;
  });

  console.log(`Sports groups (by title)   : ${sports.length}`);
  console.log(`Still active (end-date ok) : ${active.length}\n`);

  if (!active.length) {
    console.log('  No active sports markets found in this scan.\n');
    return active;
  }

  active.sort((a, b) => b.traders.length - a.traders.length);

  for (const g of active.slice(0, 30)) {
    const prices = g.traders.map(t => t.curPrice).filter(p => p > 0.02);
    const avg    = prices.reduce((a, b) => a + b, 0) / prices.length;
    const w = g.traders.filter(t => t.isWeekly).length;
    const m = g.traders.filter(t => t.isMonthly).length;
    const cat = inferCategory(g.title);
    console.log(`[${g.traders.length}T | ${(avg * 100).toFixed(1)}¢ ${toOdds(avg)} | W:${w} M:${m} | ${cat}] ${g.outcome} — ${g.title.slice(0, 75)}`);
  }
  console.log();
  return active;
}

// ─────────────────────────────────────────────────────────────
// STEP 5 — Run actual getFilteredMarkets
// ─────────────────────────────────────────────────────────────
async function step5() {
  console.log(`\n${hr()}`);
  console.log("STEP 5 — ACTUAL getFilteredMarkets(null, {sportsOnly:true, periods:['weekly','monthly']})");
  console.log(hr());

  const start   = Date.now();
  const markets = await getFilteredMarkets(null, { sportsOnly: true, periods: ['weekly', 'monthly'] });

  console.log(`\nReturned ${markets.length} market(s) in ${elapsed(start)}`);

  if (markets.length > 0) {
    for (const m of markets) {
      const odds = toOdds(m.price);
      console.log(`  [${m.traderCount}T | ${(m.price * 100).toFixed(1)}¢ ${odds} | ${m.category}] ${m.outcome} — ${m.question.slice(0, 80)}`);
    }
  } else {
    console.log('  (none)');
    console.log('  If STEP 4 showed sports groups, they were dropped by end-date or a second price check.');
    console.log('  Check the [polymarket] log lines above for clues.');
  }
}

// ─────────────────────────────────────────────────────────────
// MAIN
// ─────────────────────────────────────────────────────────────
const mainStart = Date.now();
console.log(`\nPolymarket Pipeline Debugger — ${new Date().toISOString()}`);
console.log(`Config: MAX_FAVORITE_ODDS=${MAX_FAVORITE_ODDS}  MAX_PRICE=${MAX_PRICE.toFixed(4)}  MIN_OVERLAP=3`);
console.log('Approach: group FIRST, use title from positions API, GAMMA only as fallback\n');

const { combined, weeklySet, monthlySet } = await step1();
if (!combined.length) { console.log('\nNo wallets — stopping.'); process.exit(1); }

const positions = await step2(combined, weeklySet, monthlySet);
if (!positions.length) { console.log('\nNo positions — stopping.'); process.exit(1); }

const { priceOk } = step3(positions);
step4(priceOk);
await step5();

console.log(`\n${hr()}`);
console.log(`TOTAL RUN TIME: ${elapsed(mainStart)}`);
console.log(hr());

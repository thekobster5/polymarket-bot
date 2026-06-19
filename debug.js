import dotenv from 'dotenv';
dotenv.config();

const DATA_API      = 'https://data-api.polymarket.com';
const GAMMA_API     = 'https://gamma-api.polymarket.com';
const LEADERBOARD_URL = 'https://polymarket.com/leaderboard';

const NOW_UNIX = () => Math.floor(Date.now() / 1000);
const sleep    = (ms) => new Promise(r => setTimeout(r, ms));

const HEADERS = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' };

async function get(url) {
  const res = await fetch(url, { headers: HEADERS });
  if (!res.ok) throw new Error(`HTTP ${res.status} — ${url}`);
  return res.json();
}

// ── STEP 1: Leaderboard scrape ────────────────────────────────────────────────

async function step1() {
  console.log('\n══════════════════════════════════════════════════');
  console.log('STEP 1 — Leaderboard scrape');
  console.log('══════════════════════════════════════════════════');

  let html;
  let res;
  try {
    res  = await fetch(LEADERBOARD_URL, { headers: HEADERS });
    html = await res.text();
    console.log(`HTTP status : ${res.status}`);
    console.log(`Page size   : ${html.length.toLocaleString()} chars`);
  } catch (err) {
    console.error('FAIL — fetch error:', err.message);
    return [];
  }

  const matches = html.match(/0x[a-fA-F0-9]{40}/g) ?? [];
  const unique  = [...new Set(matches.map(a => a.toLowerCase()))];
  console.log(`Wallet addresses in HTML : ${unique.length}`);

  if (unique.length === 0) {
    console.log('\n⚠️  No wallets in HTML — page is likely a client-rendered SPA.');
    console.log('First 600 chars of response:');
    console.log(html.slice(0, 600));

    // Check for Next.js embedded data
    const nd = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
    if (nd) {
      console.log('\n✓ Found __NEXT_DATA__ — checking for leaderboard data...');
      try {
        const parsed = JSON.parse(nd[1]);
        const keys   = Object.keys(parsed?.props?.pageProps ?? {});
        console.log('pageProps keys:', keys);
        const raw    = JSON.stringify(parsed);
        const wals   = raw.match(/0x[a-fA-F0-9]{40}/g) ?? [];
        console.log(`Wallet addresses inside __NEXT_DATA__: ${[...new Set(wals)].length}`);
      } catch { console.log('Could not parse __NEXT_DATA__'); }
    }

    console.log('\n--- Probing data-api leaderboard endpoints ---');
    const probes = [
      `${DATA_API}/leaderboard?limit=100`,
      `${DATA_API}/leaderboard?limit=100&window=weekly`,
      `${DATA_API}/leaderboard?limit=100&window=monthly`,
      `${DATA_API}/leaderboard?limit=100&period=weekly`,
      `${DATA_API}/leaderboard?limit=100&period=monthly`,
      'https://gamma-api.polymarket.com/leaderboard?limit=100',
      'https://polymarket.com/api/leaderboard',
    ];
    for (const ep of probes) {
      await sleep(400);
      try {
        const r   = await fetch(ep, { headers: HEADERS });
        const txt = await r.text();
        let preview;
        try { preview = JSON.stringify(JSON.parse(txt)).slice(0, 120); }
        catch { preview = txt.slice(0, 120); }
        const wals = (txt.match(/0x[a-fA-F0-9]{40}/g) ?? []).length;
        console.log(`[${r.status}] ${ep}  →  ${wals} addresses  ${preview}`);
      } catch (e) {
        console.log(`[ERR] ${ep}  →  ${e.message}`);
      }
    }
    return [];
  }

  console.log(`Sample: ${unique.slice(0, 3).join(' | ')}`);
  return unique;
}

// ── STEP 2: Confirm all leaderboard wallets are passed through ───────────────
// Activity pre-filtering was removed — it eliminated position-holders who
// hold long-term and don't trade every 72h, causing 0 overlap groups.

async function step2(wallets) {
  console.log('\n══════════════════════════════════════════════════');
  console.log('STEP 2 — All leaderboard wallets pass (no activity pre-filter)');
  console.log('══════════════════════════════════════════════════');
  console.log(`Reason: wallets that trade constantly (scalpers) have 0 open positions.`);
  console.log(`Wallets with open positions are long-term holders who may not trade daily.`);
  console.log(`The leaderboard already guarantees quality — no additional filter needed.`);
  console.log(`Passing all ${wallets.length} wallets to Step 3.`);
  return wallets;
}

// ── STEP 3: Positions for all wallets (sample first 20 in debug) ─────────────

async function step3(wallets) {
  const sample = wallets.slice(0, 20);
  console.log('\n══════════════════════════════════════════════════');
  console.log(`STEP 3 — Open positions for first ${sample.length} wallets (full run uses all ${wallets.length})`);
  console.log('══════════════════════════════════════════════════');

  const all = [];
  for (const wallet of sample) {
    await sleep(300);
    let positions;
    try {
      positions = await get(`${DATA_API}/positions?user=${wallet}&limit=500`);
    } catch (err) {
      console.log(`${wallet.slice(0, 12)}…  ERROR: ${err.message}`);
      continue;
    }

    const pos  = Array.isArray(positions) ? positions : [];
    const open = pos.filter(p => p.conditionId && p.outcome);
    const size0 = pos.filter(p => parseFloat(p.size ?? 0) === 0).length;
    console.log(`${wallet.slice(0, 12)}…  total=${pos.length}  with_conditionId+outcome=${open.length}  size=0: ${size0}`);

    if (pos.length > 0 && open.length === 0) {
      console.log('    Sample position:', JSON.stringify(pos[0]).slice(0, 200));
    }

    for (const p of open) all.push({ wallet, ...p });
  }

  console.log(`\nTotal open positions: ${all.length}`);
  return all;
}

// ── STEP 4: Group by conditionId:outcome ─────────────────────────────────────

function step4(positions) {
  console.log('\n══════════════════════════════════════════════════');
  console.log('STEP 4 — Group positions by conditionId:outcome');
  console.log('══════════════════════════════════════════════════');

  const map = new Map();
  for (const pos of positions) {
    const key = `${pos.conditionId}:${pos.outcome}`;
    if (!map.has(key)) map.set(key, { conditionId: pos.conditionId, outcome: pos.outcome, traders: [] });
    map.get(key).traders.push({
      wallet:       pos.wallet,
      size:         parseFloat(pos.size         ?? 0),
      currentValue: parseFloat(pos.currentValue  ?? 0),
      curPrice:     parseFloat(pos.curPrice      ?? 0),
    });
  }

  const all      = [...map.values()];
  const with3    = all.filter(g => g.traders.length >= 3);
  const sizeDist = {};
  for (const g of all) {
    const n = g.traders.length;
    sizeDist[n] = (sizeDist[n] ?? 0) + 1;
  }

  console.log(`Unique conditionId:outcome pairs  : ${all.length}`);
  console.log(`Groups with 3+ traders (pre-price): ${with3.length}`);
  console.log(`Trader-count distribution         :`, Object.entries(sizeDist).sort((a,b)=>+a[0]-+b[0]).map(([k,v])=>`${k}×${v}`).join('  '));
  return with3;
}

// ── STEP 5: Price filter ≤ 0.70 ──────────────────────────────────────────────

function step5(groups) {
  console.log('\n══════════════════════════════════════════════════');
  console.log('STEP 5 — Price filter (avg curPrice ≤ 0.70)');
  console.log('══════════════════════════════════════════════════');

  const afterFilter = groups.filter(g => {
    const prices = g.traders.map(t => t.curPrice).filter(p => p > 0.02);
    if (!prices.length) return false;
    const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
    return avg <= 0.70;
  });

  // Distribution of avg prices
  const buckets = { '0-0.25': 0, '0.26-0.50': 0, '0.51-0.70': 0, '>0.70': 0, 'no_price': 0 };
  for (const g of groups) {
    const prices = g.traders.map(t => t.curPrice).filter(p => p > 0.02);
    if (!prices.length) { buckets['no_price']++; continue; }
    const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
    if      (avg <= 0.25) buckets['0-0.25']++;
    else if (avg <= 0.50) buckets['0.26-0.50']++;
    else if (avg <= 0.70) buckets['0.51-0.70']++;
    else                  buckets['>0.70']++;
  }

  console.log(`Groups passing price filter: ${afterFilter.length} / ${groups.length}`);
  console.log('Price distribution:', JSON.stringify(buckets));
  return afterFilter;
}

// ── STEP 6: Market details / "not yet resolved" filter ───────────────────────

async function step6(groups) {
  console.log('\n══════════════════════════════════════════════════');
  console.log('STEP 6 — Market details + "not yet resolved" filter');
  console.log(`         (checking first ${Math.min(groups.length, 15)} groups)`);
  console.log('══════════════════════════════════════════════════');

  const now     = Date.now();
  let passed    = 0, expired = 0, resolved = 0, noMarket = 0, priceRejected = 0;

  for (const group of groups.slice(0, 15)) {
    await sleep(400);
    let markets;
    try {
      markets = await get(`${GAMMA_API}/markets?conditionId=${group.conditionId}`);
    } catch (err) {
      console.log(`  ${group.conditionId.slice(0,10)}…  ERROR: ${err.message}`);
      continue;
    }

    const arr    = Array.isArray(markets) ? markets : (markets?.value ?? []);
    const market = arr[0];
    if (!market) { noMarket++; console.log(`  ${group.conditionId.slice(0,10)}…  no market found`); continue; }

    const endDate   = market.endDate ?? market.end_date_iso ?? null;
    const suffix    = endDate?.length === 10 ? 'T23:59:59Z' : '';
    const isExpired = endDate ? new Date(endDate + suffix).getTime() <= now : false;
    const isClosed  = !!(market.closed || market.resolved || market.active === false);

    // Price from market
    let price = null;
    try {
      const prices   = JSON.parse(market.outcomePrices ?? '[]').map(Number);
      const outcomes = JSON.parse(market.outcomes      ?? '["Yes","No"]');
      const idx      = outcomes.findIndex(o => o === group.outcome);
      price          = idx >= 0 ? prices[idx] : null;
    } catch {}

    const status = isExpired ? 'EXPIRED' : isClosed ? 'CLOSED' : (price != null && price > 0.70) ? 'PRICE>0.70' : 'OPEN';
    if (isExpired) expired++;
    else if (isClosed) resolved++;
    else if (price != null && price > 0.70) priceRejected++;
    else passed++;

    console.log(`  ${group.conditionId.slice(0,10)}…  "${(market.question ?? '').slice(0,45)}"  price=${price?.toFixed(3)??'n/a'}  end=${endDate??'n/a'}  status=${status}`);
  }

  console.log(`\nSummary: OPEN=${passed}  EXPIRED=${expired}  CLOSED=${resolved}  PRICE>0.70=${priceRejected}  NO_MARKET=${noMarket}`);
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  console.log('Polymarket pipeline debugger — ' + new Date().toISOString());

  const wallets = await step1();
  if (!wallets.length) {
    console.log('\n✗ Cannot continue — no wallets found. Fix Step 1 first.');
    return;
  }

  const passing = await step2(wallets);
  if (!passing.length) {
    console.log('\n✗ Cannot continue — no active traders found. Fix Step 2 filters.');
    return;
  }

  const positions = await step3(passing);
  if (!positions.length) {
    console.log('\n✗ Cannot continue — no open positions. Fix Step 3.');
    return;
  }

  const groups3   = step4(positions);
  if (!groups3.length) {
    console.log('\n✗ Cannot continue — no groups with 3+ traders. Need more wallets or different filter.');
    return;
  }

  const groupsFin = step5(groups3);
  if (!groupsFin.length) {
    console.log('\n✗ Cannot continue — all groups priced > 0.70. Adjust price filter.');
    return;
  }

  await step6(groupsFin);
  console.log('\nDebug run complete.');
}

main().catch(console.error);

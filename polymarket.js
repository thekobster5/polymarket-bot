import dotenv from 'dotenv';
dotenv.config();

const LEADERBOARD_URL = 'https://polymarket.com/leaderboard';
const DATA_API        = 'https://data-api.polymarket.com';
const GAMMA_API       = 'https://gamma-api.polymarket.com';

const DELAY_MS = 300;
const NOW_UNIX = () => Math.floor(Date.now() / 1000);
const sleep    = (ms) => new Promise((r) => setTimeout(r, ms));

// Odds filter: skip markets where the favorite is stronger than this threshold.
// -200 → implied probability 200/(200+100) = 0.6667.
// Raise toward 0 to allow heavier favorites; lower toward -100 for longer odds only.
const MAX_FAVORITE_ODDS = -200;
const MAX_PRICE = Math.abs(MAX_FAVORITE_ODDS) / (Math.abs(MAX_FAVORITE_ODDS) + 100);

const SPORTS_CATEGORIES = new Set([
  'nfl', 'nba', 'mlb', 'nhl', 'worldcup', 'soccer',
  'golf', 'tennis', 'mma', 'ncaa',
]);

// ── Helpers ───────────────────────────────────────────────────────────────────

async function get(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} — ${url}`);
  return res.json();
}

export function inferCategory(question = '') {
  const q = question.toLowerCase();
  if (/\bnfl\b|super bowl|nfc |afc /.test(q))                                               return 'nfl';
  if (/\bnba\b|nba finals/.test(q))                                                          return 'nba';
  if (/\bmlb\b|baseball|world series/.test(q))                                               return 'mlb';
  if (/\bnhl\b|hockey|stanley cup/.test(q))                                                  return 'nhl';
  if (/world cup|fifa world cup|fifwc/.test(q))                                              return 'worldcup';
  if (/premier league|la liga|bundesliga|serie a|champions league|mls|\bsoccer\b/.test(q))  return 'soccer';
  if (/\bgolf\b|\bpga\b|masters|ryder cup|open championship/.test(q))                       return 'golf';
  if (/\btennis\b|wimbledon|australian open|french open|roland garros|\batp\b|\bwta\b/.test(q)) return 'tennis';
  if (/\bufc\b|\bmma\b|boxing/.test(q))                                                     return 'mma';
  if (/ncaa|college football|college basketball|march madness/.test(q))                     return 'ncaa';
  if (/president|election|senate|congress|\bvote\b|democrat|republican|\bgop\b/.test(q))    return 'politics';
  if (/bitcoin|\bbtc\b|ethereum|\beth\b|\bcrypto\b|solana|\bsol\b/.test(q))                 return 'crypto';
  if (/stock|fed rate|interest rate|\bgdp\b|nasdaq|inflation|recession/.test(q))            return 'finance';
  return 'other';
}

// ── Step 1: fetch leaderboard wallets for a single period ─────────────────────
// period: null = all-time (HTML default), 'weekly', 'monthly'

async function getTopTraderWallets(period = null) {
  const periodParam = period ? `&window=${period}` : '';

  // Primary: data-api JSON endpoint
  try {
    const data = await get(`${DATA_API}/leaderboard?limit=100${periodParam}`);
    const arr  = Array.isArray(data) ? data : (data?.data ?? data?.leaderboard ?? []);
    const addrs = arr
      .map(u => (u.address ?? u.proxyWallet ?? u.wallet ?? '').toLowerCase())
      .filter(a => /^0x[a-f0-9]{40}$/.test(a));
    const unique = [...new Set(addrs)];
    if (unique.length > 0) {
      console.log(`[polymarket] ${unique.length} wallets from data-api (period=${period ?? 'all'})`);
      return unique;
    }
  } catch (err) {
    console.warn(`[polymarket] data-api leaderboard failed (period=${period ?? 'all'}): ${err.message} — falling back to HTML`);
  }

  // Fallback: HTML scrape
  const suffix = period === 'weekly' ? '?period=weekly' : period === 'monthly' ? '?period=monthly' : '';
  let html;
  try {
    const res = await fetch(`${LEADERBOARD_URL}${suffix}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    });
    html = await res.text();
  } catch (err) {
    throw new Error('Polymarket leaderboard unavailable, try again later.');
  }

  const matches = html.match(/0x[a-fA-F0-9]{40}/g) ?? [];
  const unique  = [...new Set(matches.map(a => a.toLowerCase()))].slice(0, 100);

  if (unique.length === 0) throw new Error('Polymarket leaderboard returned no wallet addresses.');

  console.log(`[polymarket] ${unique.length} wallets from leaderboard HTML (period=${period ?? 'all'})`);
  return unique;
}

// ── Fetch and merge multiple leaderboard periods ───────────────────────────────
// Returns: { wallets: string[], weeklySet: Set, monthlySet: Set }

async function fetchCombinedWallets(periods = ['weekly', 'monthly']) {
  const weeklySet  = new Set();
  const monthlySet = new Set();

  const tryFetch = async (period, targetSet) => {
    try {
      const list = await getTopTraderWallets(period);
      list.forEach(a => targetSet.add(a));
    } catch (err) {
      console.warn(`[polymarket] ${period} leaderboard failed: ${err.message}`);
    }
  };

  if (periods.includes('weekly'))  await tryFetch('weekly',  weeklySet);
  if (periods.includes('monthly')) await tryFetch('monthly', monthlySet);

  // Both failed or periods list is empty — fall back to all-time HTML
  if (weeklySet.size === 0 && monthlySet.size === 0) {
    console.warn('[polymarket] period fetches yielded nothing — falling back to all-time leaderboard');
    const all = await getTopTraderWallets(null);
    all.forEach(a => weeklySet.add(a));
  }

  const combined = [...new Set([...weeklySet, ...monthlySet])];
  const overlap  = [...weeklySet].filter(a => monthlySet.has(a)).length;
  console.log(
    `[polymarket] combined pool: ${combined.length} unique wallets` +
    ` (${weeklySet.size} weekly, ${monthlySet.size} monthly, ${overlap} in both)`
  );
  return { wallets: combined, weeklySet, monthlySet };
}

// ── Step 2: fetch open positions and tag each with leaderboard source ──────────

async function getAllPositions(wallets, weeklySet = new Set(), monthlySet = new Set()) {
  const all = [];

  for (const wallet of wallets) {
    await sleep(DELAY_MS);

    let positions;
    try {
      positions = await get(`${DATA_API}/positions?user=${wallet}&limit=500`);
      if (!Array.isArray(positions)) positions = [];
    } catch (err) {
      console.warn(`[polymarket] skip positions ${wallet}: ${err.message}`);
      continue;
    }

    for (const pos of positions) {
      if (pos.conditionId && pos.outcome) {
        all.push({
          wallet,
          ...pos,
          isWeekly:  weeklySet.has(wallet),
          isMonthly: monthlySet.has(wallet),
        });
      }
    }
  }

  console.log(`[polymarket] ${all.length} total open positions`);
  return all;
}

// ── Step 3: group by conditionId:outcome; keep groups with 3+ traders ─────────

function groupPositions(positions) {
  const map = new Map();

  for (const pos of positions) {
    const key = `${pos.conditionId}:${pos.outcome}`;
    if (!map.has(key)) {
      map.set(key, { conditionId: pos.conditionId, outcome: pos.outcome, traders: [] });
    }
    map.get(key).traders.push({
      wallet:       pos.wallet,
      size:         parseFloat(pos.size         ?? 0),
      currentValue: parseFloat(pos.currentValue  ?? 0),
      curPrice:     parseFloat(pos.curPrice      ?? 0),
      isWeekly:     pos.isWeekly  ?? false,
      isMonthly:    pos.isMonthly ?? false,
    });
  }

  return [...map.values()].filter((group) => {
    if (group.traders.length < 3) return false;
    const prices = group.traders.map((t) => t.curPrice).filter((p) => p > 0.02);
    if (!prices.length) return false;
    const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
    return avg <= MAX_PRICE;
  });
}

// ── Step 4: fetch market details, filter sports, verify open ──────────────────

async function enrichWithMarketDetails(groups, sportsOnly = true) {
  const now     = Date.now();
  const results = [];

  for (const group of groups) {
    await sleep(DELAY_MS);

    let markets;
    try {
      markets = await get(`${GAMMA_API}/markets?conditionId=${group.conditionId}`);
      if (!Array.isArray(markets)) markets = markets?.value ?? [];
    } catch (err) {
      console.warn(`[polymarket] skip market ${group.conditionId}: ${err.message}`);
      continue;
    }

    const market = markets[0];
    if (!market) continue;

    const question = market.question ?? '';
    const category = inferCategory(question);

    if (sportsOnly && !SPORTS_CATEGORIES.has(category)) continue;

    const endDate = market.endDate ?? market.end_date_iso ?? null;
    if (endDate) {
      const suffix = endDate.length === 10 ? 'T23:59:59Z' : '';
      if (new Date(endDate + suffix).getTime() <= now) continue;
    }

    let price;
    try {
      const prices   = JSON.parse(market.outcomePrices ?? '[]').map(Number);
      const outcomes = JSON.parse(market.outcomes      ?? '["Yes","No"]');
      const idx      = outcomes.findIndex((o) => o === group.outcome);
      price          = idx >= 0 ? prices[idx] : null;
    } catch {
      price = null;
    }

    if (price == null) {
      const p = group.traders.map((t) => t.curPrice).filter((p) => p > 0.02);
      price   = p.length ? p.reduce((a, b) => a + b, 0) / p.length : null;
    }

    if (price == null || price > MAX_PRICE) continue;

    // Exact source breakdown so formatter can compute exclusive counts correctly
    const weeklyCount  = group.traders.filter(t => t.isWeekly).length;
    const monthlyCount = group.traders.filter(t => t.isMonthly).length;
    const bothCount    = group.traders.filter(t => t.isWeekly && t.isMonthly).length;

    results.push({
      conditionId:     group.conditionId,             // needed for dedup + seen-markets
      question,
      traderCount:     group.traders.length,
      outcome:         group.outcome,
      avgPositionSize: group.traders.reduce((s, t) => s + t.currentValue, 0) / group.traders.length,
      price,
      slug:            market.slug ?? '',
      eventSlug:       market.events?.[0]?.slug ?? market.slug ?? '',
      endDate:         endDate ?? '',
      category,
      weeklyCount,
      monthlyCount,
      bothCount,
    });
  }

  return results;
}

// ── Public: get raw wallet list for a period (used by debug / external callers)

export async function getTopTraders(period = null) {
  return getTopTraderWallets(period);
}

// ── Main export ───────────────────────────────────────────────────────────────
// periods:    which leaderboards to combine. Default: ['weekly', 'monthly']
// sportsOnly: true = only sports categories; false = all (used by /all command)

export async function getFilteredMarkets(
  categoryFilter = null,
  { sportsOnly = true, periods = ['weekly', 'monthly'] } = {}
) {
  const { wallets, weeklySet, monthlySet } = await fetchCombinedWallets(periods);

  if (wallets.length === 0) {
    console.log('[polymarket] No wallets found');
    return [];
  }

  const positions = await getAllPositions(wallets, weeklySet, monthlySet);
  if (positions.length === 0) {
    console.log('[polymarket] No open positions found');
    return [];
  }

  const groups = groupPositions(positions);
  console.log(`[polymarket] ${groups.length} market groups with 3+ traders, price ≤ ${MAX_PRICE.toFixed(4)} (odds ${MAX_FAVORITE_ODDS})`);

  let results = await enrichWithMarketDetails(groups, sportsOnly);

  if (categoryFilter) {
    results = results.filter((m) =>
      m.category.toLowerCase().includes(categoryFilter.toLowerCase())
    );
  }

  results.sort((a, b) => b.traderCount - a.traderCount);
  console.log(`[polymarket] ${results.length} markets returned`);
  return results;
}

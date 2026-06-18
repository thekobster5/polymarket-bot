import dotenv from 'dotenv';
dotenv.config();

const LEADERBOARD_URL = 'https://polymarket.com/leaderboard';
const DATA_API        = 'https://data-api.polymarket.com';
const GAMMA_API       = 'https://gamma-api.polymarket.com';

const DELAY_MS    = 300;
const NOW_UNIX    = () => Math.floor(Date.now() / 1000);
const sleep       = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Helpers ───────────────────────────────────────────────────────────────────

async function get(url) {
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} — ${url}`);
  return res.json();
}

function inferCategory(question = '') {
  const q = question.toLowerCase();
  if (/\bnfl\b|super bowl|nfc |afc /.test(q))                                       return 'nfl';
  if (/\bnba\b|nba finals/.test(q))                                                  return 'nba';
  if (/\bmlb\b|baseball|world series/.test(q))                                       return 'mlb';
  if (/\bnhl\b|hockey|stanley cup/.test(q))                                          return 'nhl';
  if (/world cup|fifa world cup|fifwc/.test(q))                                      return 'worldcup';
  if (/premier league|la liga|bundesliga|serie a|champions league|mls|\bsoccer\b/.test(q)) return 'soccer';
  if (/\bgolf\b|\bpga\b|masters|ryder cup|open championship/.test(q))               return 'golf';
  if (/\btennis\b|wimbledon|australian open|french open|roland garros|\batp\b|\bwta\b/.test(q)) return 'tennis';
  if (/\bufc\b|\bmma\b|boxing/.test(q))                                              return 'mma';
  if (/ncaa|college football|college basketball|march madness/.test(q))             return 'ncaa';
  if (/president|election|senate|congress|\bvote\b|democrat|republican|\bgop\b/.test(q)) return 'politics';
  if (/bitcoin|\bbtc\b|ethereum|\beth\b|\bcrypto\b|solana|\bsol\b/.test(q))         return 'crypto';
  if (/stock|fed rate|interest rate|\bgdp\b|nasdaq|inflation|recession/.test(q))    return 'finance';
  return 'other';
}

// ── Step 1: scrape leaderboard HTML for wallet addresses ──────────────────────

async function getTopTraderWallets() {
  let html;
  try {
    const res = await fetch(LEADERBOARD_URL, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
    });
    html = await res.text();
  } catch (err) {
    throw new Error('Polymarket leaderboard unavailable, try again later.');
  }

  const matches = html.match(/0x[a-fA-F0-9]{40}/g) ?? [];
  const unique  = [...new Set(matches.map((a) => a.toLowerCase()))].slice(0, 100);

  if (unique.length === 0) {
    throw new Error('Polymarket leaderboard unavailable, try again later.');
  }

  console.log(`[polymarket] ${unique.length} wallets scraped from leaderboard`);
  return unique;
}

// ── Step 2: filter active traders by recent activity ─────────────────────────

async function getActiveTraders(wallets) {
  const CUTOFF_30D = NOW_UNIX() - 2592000; // 30 days in seconds
  const CUTOFF_72H = NOW_UNIX() - 259200;  // 72 hours in seconds

  const active = [];

  for (let i = 0; i < wallets.length; i++) {
    const wallet = wallets[i];
    await sleep(DELAY_MS);

    let activity;
    try {
      activity = await get(`${DATA_API}/activity?user=${wallet}&limit=500`);
      if (!Array.isArray(activity)) activity = [];
    } catch (err) {
      console.warn(`[polymarket] skip activity ${wallet}: ${err.message}`);
      continue;
    }

    const trades30d = activity.filter((a) => a.type === 'TRADE' && a.timestamp > CUTOFF_30D);
    const trades72h = activity.filter((a) => a.type === 'TRADE' && a.timestamp > CUTOFF_72H);

    if (trades30d.length >= 20 && trades72h.length >= 1) {
      active.push(wallet);
      console.log(`[polymarket] ✓ active trader ${active.length}: ${wallet} (${trades30d.length} trades/30d)`);
    }
  }

  console.log(`[polymarket] ${active.length} / ${wallets.length} traders qualify`);
  return active;
}

// ── Step 3: fetch open positions for qualifying traders ───────────────────────

async function getAllPositions(wallets) {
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
        all.push({ wallet, ...pos });
      }
    }
  }

  console.log(`[polymarket] ${all.length} total open positions`);
  return all;
}

// ── Step 4: group positions and keep markets with 3+ traders on same side ────

function groupPositions(positions) {
  const map = new Map();

  for (const pos of positions) {
    const key = `${pos.conditionId}:${pos.outcome}`;

    if (!map.has(key)) {
      map.set(key, {
        conditionId: pos.conditionId,
        outcome:     pos.outcome,
        traders:     [],
      });
    }

    map.get(key).traders.push({
      wallet:       pos.wallet,
      size:         parseFloat(pos.size         ?? 0),
      currentValue: parseFloat(pos.currentValue  ?? 0),
      curPrice:     parseFloat(pos.curPrice      ?? 0),
    });
  }

  // Keep only groups where 3+ traders hold the same side
  // and the position's current price is ≤ 0.70
  return [...map.values()].filter((group) => {
    if (group.traders.length < 3) return false;
    const prices = group.traders.map((t) => t.curPrice).filter((p) => p > 0.02);
    if (!prices.length) return false;
    const avgPrice = prices.reduce((a, b) => a + b, 0) / prices.length;
    return avgPrice <= 0.70;
  });
}

// ── Step 5: fetch market details and verify end date ─────────────────────────

async function enrichWithMarketDetails(groups) {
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

    // Check end date is in the future
    const endDate  = market.endDate ?? market.end_date_iso ?? null;
    if (endDate) {
      const suffix  = endDate.length === 10 ? 'T23:59:59Z' : '';
      if (new Date(endDate + suffix).getTime() <= now) continue;
    }

    // Current price from market data (outcomePrices is a JSON string ["0.40","0.60"])
    let price;
    try {
      const prices   = JSON.parse(market.outcomePrices ?? '[]').map(Number);
      const outcomes = JSON.parse(market.outcomes      ?? '["Yes","No"]');
      const idx      = outcomes.findIndex((o) => o === group.outcome);
      price          = idx >= 0 ? prices[idx] : null;
    } catch {
      price = null;
    }

    // Fall back to averaged curPrice from position data
    if (price == null) {
      const p = group.traders.map((t) => t.curPrice).filter((p) => p > 0.02);
      price   = p.length ? p.reduce((a, b) => a + b, 0) / p.length : null;
    }

    if (price == null || price > 0.70) continue;

    const slug    = market.slug ?? '';
    const eventSlug = market.events?.[0]?.slug ?? slug;

    // Average position value across traders holding this side
    const avgPositionSize = group.traders.reduce((s, t) => s + t.currentValue, 0) / group.traders.length;

    results.push({
      question:        market.question ?? '',
      traderCount:     group.traders.length,
      outcome:         group.outcome,
      avgPositionSize,
      price,
      slug,
      eventSlug,
      endDate:         endDate ?? '',
      category:        inferCategory(market.question ?? ''),
    });
  }

  return results;
}

// ── Main export ───────────────────────────────────────────────────────────────

export async function getFilteredMarkets(categoryFilter = null) {
  // Step 1
  const wallets = await getTopTraderWallets();

  // Step 2
  const activeTraders = await getActiveTraders(wallets);
  if (activeTraders.length === 0) {
    console.log('[polymarket] No active traders found');
    return [];
  }

  // Step 3
  const positions = await getAllPositions(activeTraders);
  if (positions.length === 0) {
    console.log('[polymarket] No open positions found');
    return [];
  }

  // Step 4
  const groups = groupPositions(positions);
  console.log(`[polymarket] ${groups.length} market groups with 3+ traders, price ≤ 0.70`);

  // Step 5
  let results = await enrichWithMarketDetails(groups);

  // Apply category filter if provided
  if (categoryFilter) {
    results = results.filter((m) =>
      m.category.toLowerCase().includes(categoryFilter.toLowerCase())
    );
  }

  // Sort by trader count descending
  results.sort((a, b) => b.traderCount - a.traderCount);

  console.log(`[polymarket] ${results.length} markets returned`);
  return results;
}

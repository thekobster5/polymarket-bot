import axios from 'axios';
import dotenv from 'dotenv';

dotenv.config();

const DATA_API     = 'https://data-api.polymarket.com';
const GAMMA_API    = 'https://gamma-api.polymarket.com';
const LEADERBOARD_URL = 'https://polymarket.com/leaderboard';

const DELAY = 500; // ms between every API call

const http  = axios.create({ timeout: 15000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Step 1: leaderboard wallets ───────────────────────────────────────────────

async function fetchLeaderboardWallets() {
  // Try Gamma API first
  try {
    const res  = await http.get(`${GAMMA_API}/leaderboard`, {
      params: { window: 'monthly', sort: 'profit', limit: 100 },
    });
    const list = Array.isArray(res.data) ? res.data : res.data?.value ?? res.data?.data ?? [];
    const addrs = list.map((t) => t.proxyWallet ?? t.address ?? t.wallet).filter(Boolean);
    if (addrs.length > 0) {
      console.log(`[polymarket] ${addrs.length} wallets from Gamma leaderboard`);
      return addrs;
    }
  } catch { /* fall through to scrape */ }

  // Fallback: scrape the leaderboard page and extract 0x addresses
  await sleep(DELAY);
  const res  = await http.get(LEADERBOARD_URL, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36' },
  });
  const html    = typeof res.data === 'string' ? res.data : JSON.stringify(res.data);
  const matches = [...html.matchAll(/0x[0-9a-fA-F]{40}/g)].map((m) => m[0].toLowerCase());
  const unique  = [...new Set(matches)].slice(0, 100);
  console.log(`[polymarket] ${unique.length} wallets scraped from leaderboard page`);
  return unique;
}

// ── Steps 3 & 5: per-trader API calls ────────────────────────────────────────

async function fetchActivity(address) {
  const res  = await http.get(`${DATA_API}/activity`, {
    params: { user: address, limit: 500, sortBy: 'TIMESTAMP' },
  });
  const data = res.data;
  return Array.isArray(data) ? data : data?.value ?? [];
}

async function fetchPositions(address) {
  const res  = await http.get(`${DATA_API}/positions`, {
    params: { user: address, limit: 500 },
  });
  const data = res.data;
  return Array.isArray(data) ? data : data?.value ?? [];
}

// ── Step 4 helpers ────────────────────────────────────────────────────────────

const MS_30D = 30 * 24 * 60 * 60 * 1000;
const MS_72H =  3 * 24 * 60 * 60 * 1000;

// Activity timestamps are Unix seconds → convert to ms
function toMs(ts) {
  if (!ts) return 0;
  return typeof ts === 'string' ? new Date(ts).getTime() : ts * 1000;
}

function traderQualifies(activity) {
  const now    = Date.now();
  const trades = activity.filter((a) => a.type === 'TRADE');
  const in30d  = trades.filter((a) => now - toMs(a.timestamp) <= MS_30D);
  const in72h  = trades.filter((a) => now - toMs(a.timestamp) <= MS_72H);
  return in30d.length >= 20 && in72h.length >= 1;
}

// ── Category inference (Polymarket has no category field) ─────────────────────

const CATEGORY_RULES = [
  { cat: 'nfl',                keys: ['nfl', 'super bowl', 'nfc ', 'afc '] },
  { cat: 'nba',                keys: ['nba', 'nba finals'] },
  { cat: 'mlb',                keys: ['mlb', 'baseball', 'world series'] },
  { cat: 'nhl',                keys: ['nhl', 'hockey', 'stanley cup'] },
  { cat: 'college football',   keys: ['ncaaf', 'cfb', 'college football', 'ncaafb'] },
  { cat: 'college basketball', keys: ['ncaab', 'march madness', 'college basketball'] },
  { cat: 'world cup',          keys: ['world cup', 'fifa world cup', 'fifwc'] },
  { cat: 'soccer',             keys: ['premier league', 'la liga', 'bundesliga', 'serie a',
                                       'champions league', 'europa league', 'mls', 'copa',
                                       'nations league', 'soccer'] },
  { cat: 'golf',               keys: ['golf', 'pga', 'masters', 'open championship',
                                       'ryder cup', 'lpga'] },
  { cat: 'tennis',             keys: ['tennis', 'wimbledon', 'us open', 'australian open',
                                       'french open', 'atp', 'wta', 'roland garros'] },
  { cat: 'mma',                keys: ['ufc', 'mma', 'bellator', 'boxing'] },
  { cat: 'politics',           keys: ['president', 'election', 'senate', 'congress', 'vote',
                                       'democrat', 'republican', 'gop', 'ballot', 'governor',
                                       'prime minister', 'parliament'] },
  { cat: 'crypto',             keys: ['bitcoin', 'btc', 'ethereum', 'eth', 'crypto', 'solana',
                                       'sol', 'doge', 'xrp', 'defi', 'nft'] },
  { cat: 'finance',            keys: ['stock', 'fed rate', 'interest rate', 'gdp', 's&p',
                                       'nasdaq', 'dow', 'inflation', 'recession', 'ipo'] },
  { cat: 'entertainment',      keys: ['oscars', 'grammy', 'emmy', 'golden globe', 'box office',
                                       'album', 'movie', 'netflix', 'spotify'] },
];

function inferCategory(question = '') {
  const text = question.toLowerCase();
  for (const { cat, keys } of CATEGORY_RULES) {
    if (keys.some((k) => text.includes(k))) return cat;
  }
  return 'other';
}

// ── Main export ───────────────────────────────────────────────────────────────

export async function getFilteredMarkets(sportCategory = null) {
  // Step 1
  const wallets = await fetchLeaderboardWallets();
  console.log(`[polymarket] Checking ${wallets.length} wallets for activity…`);
  await sleep(DELAY);

  const qualifyingPositions = []; // { address, ...positionFields }

  for (let i = 0; i < wallets.length; i++) {
    const address = wallets[i];

    // Step 3: fetch activity
    let activity;
    try {
      activity = await fetchActivity(address);
      await sleep(DELAY);
    } catch (err) {
      console.error(`[polymarket] activity error [${address}]: ${err.message}`);
      await sleep(DELAY);
      continue;
    }

    // Step 4: check qualifying criteria — skip positions fetch if not needed
    if (!traderQualifies(activity)) continue;

    console.log(`[polymarket] ✓ trader ${i + 1} qualifies: ${address}`);

    // Step 5: fetch positions
    let positions;
    try {
      positions = await fetchPositions(address);
      await sleep(DELAY);
    } catch (err) {
      console.error(`[polymarket] positions error [${address}]: ${err.message}`);
      await sleep(DELAY);
      continue;
    }

    for (const pos of positions) {
      if (pos.conditionId && pos.outcome) {
        qualifyingPositions.push({ address, ...pos });
      }
    }
  }

  console.log(`[polymarket] ${qualifyingPositions.length} positions from qualifying traders`);

  // Step 6: group by conditionId + outcome, keep 3+ traders on the same side
  const marketMap = new Map();

  for (const pos of qualifyingPositions) {
    const key = `${pos.conditionId}:${pos.outcome}`;

    if (!marketMap.has(key)) {
      marketMap.set(key, {
        conditionId: pos.conditionId,
        question:    pos.title ?? '',
        slug:        pos.slug ?? '',
        eventSlug:   pos.eventSlug ?? pos.slug ?? '',
        outcome:     pos.outcome,           // 'Yes' or 'No'
        endDate:     pos.endDate ?? null,
        traders:     [],
      });
    }

    marketMap.get(key).traders.push({
      address:      pos.address,
      size:         parseFloat(pos.size         ?? 0),
      avgPrice:     parseFloat(pos.avgPrice      ?? 0),
      initialValue: parseFloat(pos.initialValue  ?? 0),
      currentValue: parseFloat(pos.currentValue  ?? 0),
      curPrice:     parseFloat(pos.curPrice      ?? 0),
    });
  }

  const candidates = [...marketMap.values()].filter((m) => m.traders.length >= 3);
  console.log(`[polymarket] ${candidates.length} markets with 3+ traders on same side`);

  // Step 7: filter by price ≤ 0.70 and end_date in the future
  const now     = Date.now();
  const results = [];

  for (const market of candidates) {
    // End date check — positions use "YYYY-MM-DD" date-only strings
    if (market.endDate) {
      const suffix  = market.endDate.length === 10 ? 'T23:59:59Z' : '';
      const endTime = new Date(market.endDate + suffix).getTime();
      if (endTime <= now) continue;
    }

    // Price: average curPrice across holders of this outcome
    const prices       = market.traders.map((t) => t.curPrice).filter((p) => p > 0.02);
    if (!prices.length) continue;
    const currentPrice = prices.reduce((a, b) => a + b, 0) / prices.length;
    if (currentPrice > 0.70) continue;

    // Category filter
    const category = inferCategory(market.question);
    if (sportCategory && !category.toLowerCase().includes(sportCategory.toLowerCase())) continue;

    // Aggregate stats
    const avgPositionSize = market.traders.reduce((s, t) => s + t.currentValue, 0) / market.traders.length;

    const initVals  = market.traders.map((t) => t.initialValue).filter((v) => v > 0);
    const currVals  = market.traders.map((t) => t.currentValue).filter((v) => v > 0);
    const avgInit   = initVals.length ? initVals.reduce((a, b) => a + b, 0) / initVals.length : 0;
    const avgCurr   = currVals.length ? currVals.reduce((a, b) => a + b, 0) / currVals.length : 0;
    const positionChangePct = avgInit > 0
      ? Number(((avgCurr - avgInit) / avgInit) * 100).toFixed(2)
      : '0.00';

    results.push({
      question:         market.question,
      slug:             market.slug,
      eventSlug:        market.eventSlug,
      conditionId:      market.conditionId,
      outcome:          market.outcome,
      traderCount:      market.traders.length,
      currentPrice,
      avgPositionSize,  // avg current USD value of position
      positionChangePct,
      endDate:          market.endDate,
      category,
    });
  }

  results.sort((a, b) => b.traderCount - a.traderCount);
  console.log(`[polymarket] ${results.length} markets pass all filters`);
  return results;
}

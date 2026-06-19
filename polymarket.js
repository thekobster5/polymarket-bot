import dotenv from 'dotenv';
dotenv.config();

const LEADERBOARD_URL = 'https://polymarket.com/leaderboard';
const DATA_API        = 'https://data-api.polymarket.com';
const GAMMA_API       = 'https://gamma-api.polymarket.com';

// ── Config ────────────────────────────────────────────────────────────────────

// Odds filter: skip markets where the favorite is stronger than this threshold.
// -200 → implied probability 200/(200+100) = 0.6667.
// Raise toward 0 to allow heavier favorites; lower toward -100 for longer odds only.
const MAX_FAVORITE_ODDS  = -200;
const MAX_PRICE          = Math.abs(MAX_FAVORITE_ODDS) / (Math.abs(MAX_FAVORITE_ODDS) + 100);

// Position fetching: parallel batches keep total time under ~10s for 72 wallets.
const POSITION_BATCH_SIZE = 5;
const POSITION_BATCH_GAP  = 200;  // ms between batches

// GAMMA is now only a fallback for positions missing a title field (rare).
// Hard cap so a bad data set can't trigger hundreds of slow GAMMA calls.
const GAMMA_DELAY_MS    = 300;
const GAMMA_LOOKUP_CAP  = 100;

// Hard wall on total scan time. Returns [] if exceeded rather than hanging.
const SCAN_TIMEOUT_MS = 45_000;

// Horizon filter: skip markets resolving more than this many days from now.
// Filters out season-long futures like "Super Bowl winner" while keeping this week's games.
const MAX_DAYS_UNTIL_RESOLUTION = 30;

// Win rate: require at least this many resolved trades to report a win rate.
// Traders below this threshold are shown as "insufficient data".
const MIN_RESOLVED_TRADES = 10;

// Optional win rate floor: set > 0 (e.g. 0.55) to hide groups where avg win rate is below
// the threshold. 0 = off (show everything regardless of win rate).
const MIN_WIN_RATE_THRESHOLD = 0;

const NOW_UNIX = () => Math.floor(Date.now() / 1000);
const sleep    = (ms) => new Promise((r) => setTimeout(r, ms));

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

// Computes win rate for one wallet from its activity records.
// Win/loss is determined per conditionId: net P/L > 0 = WIN, ≤ 0 = LOSS.
// Open positions (still held) are excluded so they don't inflate loss counts.
function computeWinRate(activity, openConditionIds) {
  const byMarket = new Map();

  for (const rec of activity) {
    const cid = rec.conditionId;
    if (!cid) continue;
    if (!byMarket.has(cid)) byMarket.set(cid, { totalIn: 0, totalOut: 0 });
    const m   = byMarket.get(cid);
    const usd = parseFloat(rec.usdcSize ?? 0);
    if (rec.type === 'TRADE'  && rec.side === 'BUY')  m.totalIn  += usd;
    if (rec.type === 'TRADE'  && rec.side === 'SELL') m.totalOut += usd;
    if (rec.type === 'REDEEM')                         m.totalOut += usd;
  }

  let wins = 0, losses = 0;
  for (const [cid, { totalIn, totalOut }] of byMarket) {
    if (openConditionIds.has(cid)) continue;  // still open — don't count yet
    if (totalIn === 0) continue;              // no buys (rebates only, etc.)
    if (totalOut > totalIn) wins++;
    else losses++;
  }

  const resolvedTradeCount = wins + losses;
  return {
    winRate:            resolvedTradeCount >= MIN_RESOLVED_TRADES ? wins / resolvedTradeCount : null,
    wins,
    losses,
    resolvedTradeCount,
  };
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

// ── Step 1: leaderboard wallet fetching ──────────────────────────────────────

async function getTopTraderWallets(period = null) {
  const periodParam = period ? `&window=${period}` : '';

  // Primary: data-api JSON endpoint
  try {
    const data  = await get(`${DATA_API}/leaderboard?limit=100${periodParam}`);
    const arr   = Array.isArray(data) ? data : (data?.data ?? data?.leaderboard ?? []);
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
  } catch {
    throw new Error('Polymarket leaderboard unavailable, try again later.');
  }

  const matches = html.match(/0x[a-fA-F0-9]{40}/g) ?? [];
  const unique  = [...new Set(matches.map(a => a.toLowerCase()))].slice(0, 100);
  if (unique.length === 0) throw new Error('Polymarket leaderboard returned no wallet addresses.');

  console.log(`[polymarket] ${unique.length} wallets from leaderboard HTML (period=${period ?? 'all'})`);
  return unique;
}

async function fetchCombinedWallets(periods = ['weekly', 'monthly']) {
  const weeklySet   = new Set();
  const monthlySet  = new Set();
  const walletRanks = new Map(); // wallet → best rank position (1 = top of leaderboard)

  const tryFetch = async (period, targetSet) => {
    try {
      const wallets = await getTopTraderWallets(period);
      wallets.forEach((addr, i) => {
        targetSet.add(addr);
        const rank = i + 1;
        if (!walletRanks.has(addr) || rank < walletRanks.get(addr)) {
          walletRanks.set(addr, rank);
        }
      });
    } catch (err) {
      console.warn(`[polymarket] ${period} leaderboard failed: ${err.message}`);
    }
  };

  if (periods.includes('weekly'))  await tryFetch('weekly',  weeklySet);
  if (periods.includes('monthly')) await tryFetch('monthly', monthlySet);

  if (weeklySet.size === 0 && monthlySet.size === 0) {
    console.warn('[polymarket] period fetches yielded nothing — falling back to all-time leaderboard');
    (await getTopTraderWallets(null)).forEach((a, i) => {
      weeklySet.add(a);
      walletRanks.set(a, i + 1);
    });
  }

  const combined = [...new Set([...weeklySet, ...monthlySet])];
  const overlap  = [...weeklySet].filter(a => monthlySet.has(a)).length;
  console.log(`[polymarket] combined pool: ${combined.length} unique wallets (${weeklySet.size} weekly, ${monthlySet.size} monthly, ${overlap} in both)`);
  return { wallets: combined, weeklySet, monthlySet, walletRanks };
}

// ── Step 2: fetch positions in parallel batches ───────────────────────────────
// The /positions API already returns title, endDate, slug, eventSlug, curPrice —
// we capture everything here so no downstream GAMMA calls are needed.

async function getAllPositions(wallets, weeklySet = new Set(), monthlySet = new Set(), walletRanks = new Map()) {
  const all = [];

  for (let i = 0; i < wallets.length; i += POSITION_BATCH_SIZE) {
    const batch = wallets.slice(i, i + POSITION_BATCH_SIZE);

    const batchResults = await Promise.all(batch.map(async (wallet) => {
      try {
        // Fetch positions and activity in parallel — no extra round-trips.
        const [posData, actData] = await Promise.all([
          get(`${DATA_API}/positions?user=${wallet}&limit=500`),
          get(`${DATA_API}/activity?user=${wallet}&limit=500`),
        ]);

        const positions = (Array.isArray(posData) ? posData : [])
          .filter(p => p.conditionId && p.outcome);
        const activity  = Array.isArray(actData) ? actData : [];

        const openConditionIds = new Set(positions.map(p => p.conditionId));
        const { winRate, resolvedTradeCount } = computeWinRate(activity, openConditionIds);

        return positions.map(p => ({
          wallet,
          ...p,
          isWeekly:           weeklySet.has(wallet),
          isMonthly:          monthlySet.has(wallet),
          leaderboardRank:    walletRanks.get(wallet) ?? null,
          winRate,
          resolvedTradeCount,
        }));
      } catch (err) {
        console.warn(`[polymarket] skip ${wallet}: ${err.message}`);
        return [];
      }
    }));

    batchResults.forEach(r => all.push(...r));
    if (i + POSITION_BATCH_SIZE < wallets.length) await sleep(POSITION_BATCH_GAP);
  }

  console.log(`[polymarket] ${all.length} total open positions`);
  return all;
}

// ── Step 3: group by conditionId:outcome; keep 3+ traders within MAX_PRICE ───
// Market metadata (title, endDate, slug, eventSlug) is stored on the group
// from the first position — same conditionId means same market, same values.

function groupPositions(positions) {
  const map = new Map();

  for (const pos of positions) {
    const key = `${pos.conditionId}:${pos.outcome}`;
    if (!map.has(key)) {
      map.set(key, {
        conditionId: pos.conditionId,
        outcome:     pos.outcome,
        title:       pos.title     ?? '',
        endDate:     pos.endDate   ?? null,
        slug:        pos.slug      ?? '',
        eventSlug:   pos.eventSlug ?? '',
        traders:     [],
      });
    }
    map.get(key).traders.push({
      wallet:             pos.wallet,
      size:               parseFloat(pos.size        ?? 0),
      currentValue:       parseFloat(pos.currentValue ?? 0),
      curPrice:           parseFloat(pos.curPrice     ?? 0),
      isWeekly:           pos.isWeekly        ?? false,
      isMonthly:          pos.isMonthly       ?? false,
      leaderboardRank:    pos.leaderboardRank ?? null,
      winRate:            pos.winRate         ?? null,
      resolvedTradeCount: pos.resolvedTradeCount ?? 0,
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

// ── Step 4: classify, filter sports + end-date, build result objects ──────────
// Uses position data for everything. GAMMA is only called as a fallback when
// a position is missing its title field (unusual), capped at GAMMA_LOOKUP_CAP.

async function enrichWithMarketDetails(groups, sportsOnly = true) {
  const now = Date.now();
  const results = [];
  let gammaCallCount = 0;

  for (const group of groups) {
    let { title: question, endDate, slug, eventSlug } = group;

    // GAMMA fallback: only if position had no title (and we haven't hit the cap)
    if (!question) {
      if (gammaCallCount >= GAMMA_LOOKUP_CAP) {
        console.warn(`[polymarket] GAMMA cap (${GAMMA_LOOKUP_CAP}) reached — skipping ${group.conditionId}`);
        continue;
      }
      await sleep(GAMMA_DELAY_MS);
      gammaCallCount++;
      try {
        const data   = await get(`${GAMMA_API}/markets?conditionId=${group.conditionId}`);
        const arr    = Array.isArray(data) ? data : (data?.value ?? []);
        const market = arr[0];
        if (!market) continue;
        question  = market.question ?? '';
        endDate   = endDate ?? market.endDate ?? market.end_date_iso ?? null;
        slug      = slug  || market.slug || '';
        eventSlug = eventSlug || market.events?.[0]?.slug || slug;
      } catch (err) {
        console.warn(`[polymarket] GAMMA fallback failed for ${group.conditionId}: ${err.message}`);
        continue;
      }
    }

    if (!question) continue;

    const category = inferCategory(question);
    if (sportsOnly && !SPORTS_CATEGORIES.has(category)) continue;

    // End-date check: must be in the future AND within MAX_DAYS_UNTIL_RESOLUTION days
    if (endDate) {
      const suffix  = endDate.length === 10 ? 'T23:59:59Z' : '';
      const endMs   = new Date(endDate + suffix).getTime();
      const daysOut = (endMs - now) / 86_400_000;
      if (endMs <= now) continue;                          // already resolved
      if (daysOut > MAX_DAYS_UNTIL_RESOLUTION) continue;  // too far out (futures)
    }

    // Price from position curPrice (already pre-filtered in groupPositions)
    const prices = group.traders.map(t => t.curPrice).filter(p => p > 0.02);
    const price  = prices.length ? prices.reduce((a, b) => a + b, 0) / prices.length : null;
    if (price == null || price > MAX_PRICE) continue;

    const weeklyCount  = group.traders.filter(t => t.isWeekly).length;
    const monthlyCount = group.traders.filter(t => t.isMonthly).length;
    const bothCount    = group.traders.filter(t => t.isWeekly && t.isMonthly).length;

    // Win rate: average over traders with sufficient resolved-trade history.
    const tradersWithWinRate = group.traders.filter(t => t.winRate !== null);
    const avgWinRate = tradersWithWinRate.length > 0
      ? tradersWithWinRate.reduce((s, t) => s + t.winRate, 0) / tradersWithWinRate.length
      : null;

    // Optional win rate floor — skip group if avg falls below threshold.
    if (MIN_WIN_RATE_THRESHOLD > 0 && (avgWinRate === null || avgWinRate < MIN_WIN_RATE_THRESHOLD)) continue;

    // Leaderboard rank: average rank of traders in this group (lower = better).
    const tradersWithRank = group.traders.filter(t => t.leaderboardRank !== null);
    const avgLeaderboardRank = tradersWithRank.length > 0
      ? Math.round(tradersWithRank.reduce((s, t) => s + t.leaderboardRank, 0) / tradersWithRank.length)
      : null;

    results.push({
      conditionId:         group.conditionId,
      question,
      traderCount:         group.traders.length,
      outcome:             group.outcome,
      avgPositionSize:     group.traders.reduce((s, t) => s + t.currentValue, 0) / group.traders.length,
      price,
      slug,
      eventSlug,
      endDate:             endDate ?? '',
      category,
      weeklyCount,
      monthlyCount,
      bothCount,
      avgWinRate,
      tradersWithWinRate:  tradersWithWinRate.length,
      avgLeaderboardRank,
    });
  }

  const gammaMsg = gammaCallCount > 0
    ? `${gammaCallCount} GAMMA fallback call(s) for positions missing title`
    : '0 GAMMA calls — all data from positions API';
  console.log(`[polymarket] enrichment done: ${results.length} markets (${gammaMsg})`);

  return results;
}

// ── Public helpers ────────────────────────────────────────────────────────────

export async function getTopTraders(period = null) {
  return getTopTraderWallets(period);
}

// ── Main export ───────────────────────────────────────────────────────────────

async function _pipeline(categoryFilter, { sportsOnly, periods }) {
  const { wallets, weeklySet, monthlySet, walletRanks } = await fetchCombinedWallets(periods);
  if (!wallets.length) { console.log('[polymarket] No wallets found'); return []; }

  const positions = await getAllPositions(wallets, weeklySet, monthlySet, walletRanks);
  if (!positions.length) { console.log('[polymarket] No open positions found'); return []; }

  const groups = groupPositions(positions);
  console.log(`[polymarket] ${groups.length} groups with 3+ traders, avg price ≤ ${MAX_PRICE.toFixed(4)} (${MAX_FAVORITE_ODDS} odds)`);

  let results = await enrichWithMarketDetails(groups, sportsOnly);

  if (categoryFilter) {
    results = results.filter(m => m.category.toLowerCase().includes(categoryFilter.toLowerCase()));
  }

  results.sort((a, b) => b.traderCount - a.traderCount);
  console.log(`[polymarket] ${results.length} markets returned`);
  return results;
}

export async function getFilteredMarkets(
  categoryFilter = null,
  { sportsOnly = true, periods = ['weekly', 'monthly'] } = {}
) {
  let timeoutId;
  const timeout = new Promise((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error('SCAN_TIMEOUT')),
      SCAN_TIMEOUT_MS
    );
  });

  try {
    const result = await Promise.race([_pipeline(categoryFilter, { sportsOnly, periods }), timeout]);
    clearTimeout(timeoutId);
    return result;
  } catch (err) {
    clearTimeout(timeoutId);
    if (err.message === 'SCAN_TIMEOUT') {
      console.warn(`[polymarket] Scan exceeded ${SCAN_TIMEOUT_MS / 1000}s hard limit — returning empty`);
      return [];
    }
    throw err;
  }
}

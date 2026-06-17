import axios from 'axios';
import dotenv from 'dotenv';

dotenv.config();

const CLOB_API = 'https://clob.polymarket.com';
const DATA_API = 'https://data-api.polymarket.com';
const GAMMA_API = 'https://gamma-api.polymarket.com';

const http = axios.create({ timeout: 12000 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isWithinMs(timestamp, ms) {
  if (!timestamp) return false;
  return new Date(timestamp).getTime() > Date.now() - ms;
}

const MS_30D = 30 * 24 * 60 * 60 * 1000;
const MS_72H = 3 * 24 * 60 * 60 * 1000;

async function fetchLeaderboard() {
  const res = await http.get(`${DATA_API}/leaderboard`, {
    params: { window: 'all', limit: 100, offset: 0 },
  });
  const d = res.data;
  return Array.isArray(d) ? d : d.data ?? d.leaderboard ?? [];
}

async function fetchActivity(address) {
  const res = await http.get(`${DATA_API}/activity`, {
    params: { user: address, limit: 500 },
  });
  const d = res.data;
  return Array.isArray(d) ? d : d.data ?? [];
}

async function fetchPositions(address) {
  const res = await http.get(`${DATA_API}/positions`, {
    params: { user: address, sizeThreshold: 0 },
  });
  const d = res.data;
  return Array.isArray(d) ? d : d.data ?? [];
}

async function fetchClobMarket(conditionId) {
  try {
    const res = await http.get(`${CLOB_API}/markets/${conditionId}`);
    return res.data ?? null;
  } catch {
    return null;
  }
}

async function fetchGammaMarket(conditionId) {
  try {
    const res = await http.get(`${GAMMA_API}/markets`, {
      params: { condition_ids: conditionId },
    });
    const d = res.data;
    return Array.isArray(d) ? d[0] : null;
  } catch {
    return null;
  }
}

function priceForOutcome(clobMarket, outcome) {
  if (!clobMarket?.tokens?.length) return null;
  const token = clobMarket.tokens.find(
    (t) => t.outcome?.toLowerCase() === outcome?.toLowerCase()
  );
  return token ? parseFloat(token.price) : null;
}

export async function getFilteredMarkets(sportCategory = null) {
  // ── Step 1: leaderboard ──────────────────────────────────────────────────
  console.log('[polymarket] Fetching leaderboard...');
  const leaderboard = await fetchLeaderboard();
  console.log(`[polymarket] ${leaderboard.length} traders on leaderboard`);

  // ── Step 2: filter by activity ───────────────────────────────────────────
  const qualifying = [];

  for (let i = 0; i < leaderboard.length; i++) {
    const trader = leaderboard[i];
    const address = trader.proxyWallet ?? trader.proxy_wallet ?? trader.address;
    if (!address) continue;

    try {
      const activity = await fetchActivity(address);
      const ts = (a) => a.timestamp ?? a.created_at ?? a.time;
      const in30d = activity.filter((a) => isWithinMs(ts(a), MS_30D));
      const in72h = activity.filter((a) => isWithinMs(ts(a), MS_72H));

      if (in30d.length >= 20 && in72h.length >= 1) {
        qualifying.push({ ...trader, address });
      }
    } catch (err) {
      console.error(`[polymarket] Activity error ${address}: ${err.message}`);
    }

    if ((i + 1) % 10 === 0) {
      await sleep(300);
      console.log(`[polymarket] Checked ${i + 1}/${leaderboard.length} — ${qualifying.length} qualify`);
    }
  }

  console.log(`[polymarket] ${qualifying.length} active traders`);

  // ── Step 3: collect positions, group by market+outcome ───────────────────
  // key: `${conditionId}:${outcome}`
  const marketMap = new Map();

  for (let i = 0; i < qualifying.length; i++) {
    const trader = qualifying[i];

    try {
      const positions = await fetchPositions(trader.address);

      for (const pos of positions) {
        const conditionId = pos.conditionId ?? pos.condition_id;
        const outcome = pos.outcome ?? pos.side;
        if (!conditionId || !outcome) continue;

        const key = `${conditionId}:${outcome}`;
        if (!marketMap.has(key)) {
          marketMap.set(key, {
            conditionId,
            question: pos.title ?? pos.question ?? pos.market ?? '',
            slug: pos.slug ?? pos.market_slug ?? '',
            outcome,
            outcomeIndex: pos.outcomeIndex ?? pos.outcome_index ?? null,
            asset: pos.asset ?? pos.token_id ?? null,
            endDate: pos.endDate ?? pos.end_date_iso ?? pos.end_date ?? null,
            category: pos.category ?? pos.event_category ?? '',
            traders: [],
          });
        }

        marketMap.get(key).traders.push({
          address: trader.address,
          size: parseFloat(pos.size ?? pos.shares ?? 0),
          avgPrice: parseFloat(pos.avgPrice ?? pos.avg_price ?? 0),
          initialValue: parseFloat(pos.initialValue ?? pos.initial_value ?? 0),
          currentValue: parseFloat(pos.currentValue ?? pos.current_value ?? 0),
        });
      }
    } catch (err) {
      console.error(`[polymarket] Positions error ${trader.address}: ${err.message}`);
    }

    if ((i + 1) % 5 === 0) await sleep(200);
  }

  // ── Step 4: require 3+ traders on same side ──────────────────────────────
  const candidates = [...marketMap.values()].filter((m) => m.traders.length >= 3);
  console.log(`[polymarket] ${candidates.length} markets with 3+ traders on same side`);

  const now = Date.now();
  const results = [];

  for (const market of candidates) {
    // ── Category filter ────────────────────────────────────────────────────
    if (sportCategory) {
      let cat = market.category?.toLowerCase() ?? '';

      if (!cat && !market.endDate) {
        // Fetch gamma to get category + end date in one call
        const gamma = await fetchGammaMarket(market.conditionId);
        market.category = gamma?.category ?? gamma?.event_category ?? '';
        market.endDate = market.endDate ?? gamma?.end_date_iso ?? gamma?.end_date;
        cat = market.category.toLowerCase();
      }

      if (!cat.includes(sportCategory.toLowerCase())) continue;
    }

    // ── Step 6: skip resolved markets ─────────────────────────────────────
    if (market.endDate && new Date(market.endDate).getTime() <= now) continue;

    // ── Fetch CLOB market for authoritative price + end date ───────────────
    const clob = await fetchClobMarket(market.conditionId);

    if (!market.endDate) {
      market.endDate = clob?.end_date_iso ?? clob?.end_date ?? null;
      if (!market.endDate) continue; // can't confirm market is live
    }

    if (new Date(market.endDate).getTime() <= now) continue;

    // ── Step 5: price ≤ 0.70 for the held outcome ─────────────────────────
    const currentPrice =
      priceForOutcome(clob, market.outcome) ??
      market.traders.reduce((s, t) => s + t.avgPrice, 0) / market.traders.length;

    if (currentPrice === null || currentPrice > 0.70) continue;

    // ── Aggregate stats ────────────────────────────────────────────────────
    const sizes = market.traders.map((t) => t.size);
    const avgPositionSize = sizes.reduce((a, b) => a + b, 0) / sizes.length;

    const initVals = market.traders.map((t) => t.initialValue).filter((v) => v > 0);
    const currVals = market.traders.map((t) => t.currentValue).filter((v) => v > 0);
    const avgInit = initVals.length ? initVals.reduce((a, b) => a + b, 0) / initVals.length : 0;
    const avgCurr = currVals.length ? currVals.reduce((a, b) => a + b, 0) / currVals.length : 0;
    const positionChangePct =
      avgInit > 0 ? Number(((avgCurr - avgInit) / avgInit) * 100).toFixed(2) : '0.00';

    results.push({
      question: market.question,
      slug: market.slug,
      conditionId: market.conditionId,
      outcome: market.outcome,        // 'Yes' or 'No'
      traderCount: market.traders.length,
      currentPrice,                   // decimal, e.g. 0.43
      avgPositionSize,                // avg USDC value per trader
      positionChangePct,              // % change from initial → current value
      endDate: market.endDate,
      category: market.category,
    });

    await sleep(100);
  }

  results.sort((a, b) => b.traderCount - a.traderCount);
  console.log(`[polymarket] ${results.length} markets pass all filters`);
  return results;
}

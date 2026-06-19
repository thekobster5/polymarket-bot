// Parse mode: HTML — pass parse_mode: 'HTML' when sending via Telegram bot API

const CATEGORY_EMOJIS = {
  nfl:          '🏈',
  football:     '🏈',
  nba:          '🏀',
  basketball:   '🏀',
  mlb:          '⚾',
  baseball:     '⚾',
  nhl:          '🏒',
  hockey:       '🏒',
  soccer:       '⚽',
  mls:          '⚽',
  'world cup':  '🏆',
  worldcup:     '🏆',
  fifwc:        '🏆',
  tennis:       '🎾',
  golf:         '⛳',
  mma:          '🥊',
  boxing:       '🥊',
  ufc:          '🥊',
  f1:           '🏎️',
  racing:       '🏎️',
  politics:     '🏛️',
  election:     '🗳️',
  crypto:       '💰',
  bitcoin:      '₿',
  finance:      '📈',
  stocks:       '📈',
  entertainment:'🎬',
  awards:       '🏆',
  tech:         '💻',
  esports:      '🎮',
  sports:       '🏆',
};

const DEFAULT_EMOJI = '📊';

function categoryEmoji(category = '') {
  const lower = category.toLowerCase();
  for (const [key, emoji] of Object.entries(CATEGORY_EMOJIS)) {
    if (lower.includes(key)) return emoji;
  }
  return DEFAULT_EMOJI;
}

// American odds from a decimal price (implied probability)
function toAmericanOdds(price) {
  const prob = Math.max(0.01, Math.min(0.99, parseFloat(price)));
  if (prob >= 0.5) return `-${Math.round((prob / (1 - prob)) * 100)}`;
  return `+${Math.round(((1 - prob) / prob) * 100)}`;
}

// Escape HTML special chars for Telegram HTML mode
function esc(text = '') {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Build the "👥 N traders agree (X weekly, Y monthly)" tag
// Uses exact bothCount to correctly compute exclusive sub-totals.
function sourceTag(market) {
  const n    = market.traderCount;
  const w    = market.weeklyCount  ?? 0;
  const m    = market.monthlyCount ?? 0;
  const both = market.bothCount    ?? 0;

  // No source data available
  if (w === 0 && m === 0) return `<b>${n}</b> traders agree`;

  // Every trader appears in both lists — compact label
  if (both === n) return `<b>${n}</b> traders agree (weekly + monthly leaderboard)`;

  // Exclusive counts: each trader appears in exactly one bucket
  const weeklyOnly  = w - both;
  const monthlyOnly = m - both;

  const parts = [];
  if (weeklyOnly  > 0) parts.push(`${weeklyOnly} weekly`);
  if (monthlyOnly > 0) parts.push(`${monthlyOnly} monthly`);
  if (both        > 0) parts.push(`${both} both`);

  return `<b>${n}</b> traders agree (${parts.join(', ')} leaderboard)`;
}

function formatMarket(market) {
  // market.price is the field set by polymarket.js (was incorrectly currentPrice before)
  const p        = market.price ?? market.currentPrice ?? 0;
  const odds     = toAmericanOdds(p);
  const pricePct = Number(p * 100).toFixed(1);
  const avgSize  = `$${Number(market.avgPositionSize).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  const appSlug  = market.slug || market.conditionId;
  const webSlug  = market.eventSlug || market.slug || market.conditionId;

  // Win rate line
  const winRateLine = (() => {
    if (market.avgWinRate == null) return null;
    const pct  = Math.round(market.avgWinRate * 100);
    const n    = market.tradersWithWinRate ?? 0;
    const tot  = market.traderCount;
    if (n === tot) return `🎯 Avg win rate: <b>${pct}%</b> (${n} traders, 10+ resolved trades each)`;
    return `🎯 Avg win rate: <b>${pct}%</b> (${n} of ${tot} traders had sufficient data)`;
  })();

  // Leaderboard rank line
  const rankLine = market.avgLeaderboardRank != null
    ? `📊 Avg leaderboard rank: <b>#${market.avgLeaderboardRank}</b> (top traders by P/L)`
    : null;

  return [
    `📌 <b>${esc(market.question)}</b>`,
    `👥 ${sourceTag(market)}  |  avg position: <b>${avgSize}</b>`,
    `📈 Holding: <b>${esc(market.outcome)}</b>  |  Price: ${pricePct}¢  |  Odds: <b>${odds}</b>`,
    rankLine,
    winRateLine,
    `🔗 <a href="polymarket://market/${appSlug}">Open in App</a>  ·  <a href="https://polymarket.com/event/${webSlug}">View on Web</a>`,
  ].filter(Boolean).join('\n');
}

// Main export — takes array of market objects from getFilteredMarkets()
export function formatMarketsMessage(markets = []) {
  if (markets.length === 0) {
    return '📭 <i>No markets currently match the filter criteria.</i>';
  }

  const groups = new Map();
  for (const market of markets) {
    const cat = market.category?.trim() || 'Other';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(market);
  }

  const sections = [];
  for (const [category, categoryMarkets] of groups) {
    const emoji  = categoryEmoji(category);
    const header = `${emoji} <b>${esc(category.toUpperCase())}</b>`;
    const body   = categoryMarkets.map((m) => formatMarket(m)).join('\n\n');
    sections.push(`${header}\n\n${body}`);
  }

  const divider    = '─'.repeat(32);
  const disclaimer = '⚠️ <i>This is not financial advice. This shows what top traders are doing.</i>';

  return `${sections.join('\n\n' + divider + '\n\n')}\n\n${divider}\n${disclaimer}`;
}

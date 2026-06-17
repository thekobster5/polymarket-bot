// Parse mode: HTML — pass parse_mode: 'HTML' when sending via Telegram bot API

const CATEGORY_EMOJIS = {
  nfl: '🏈',
  football: '🏈',
  nba: '🏀',
  basketball: '🏀',
  mlb: '⚾',
  baseball: '⚾',
  nhl: '🏒',
  hockey: '🏒',
  soccer: '⚽',
  mls: '⚽',
  tennis: '🎾',
  golf: '⛳',
  mma: '🥊',
  boxing: '🥊',
  ufc: '🥊',
  f1: '🏎️',
  racing: '🏎️',
  politics: '🏛️',
  election: '🗳️',
  crypto: '💰',
  bitcoin: '₿',
  finance: '📈',
  stocks: '📈',
  entertainment: '🎬',
  awards: '🏆',
  tech: '💻',
  esports: '🎮',
  sports: '🏆',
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
  if (prob > 0.5) {
    return `-${Math.round((prob / (1 - prob)) * 100)}`;
  }
  if (prob < 0.5) {
    return `+${Math.round(((1 - prob) / prob) * 100)}`;
  }
  return '+100';
}

// Arrow + pct string for position size change
function changeLabel(positionChangePct) {
  const pct = parseFloat(positionChangePct);
  if (isNaN(pct) || pct === 0) return '→ unchanged';
  return pct > 0 ? `↑ +${pct}%` : `↓ ${pct}%`;
}

// Escape HTML special chars for Telegram HTML mode
function esc(text = '') {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatMarket(market, totalTraders = 100) {
  const odds = toAmericanOdds(market.currentPrice);
  const price = Number(market.currentPrice * 100).toFixed(1);
  const avgSize = `$${Number(market.avgPositionSize).toLocaleString('en-US', { maximumFractionDigits: 0 })}`;
  const change = changeLabel(market.positionChangePct);
  const slug = market.slug || market.conditionId;

  return [
    `📌 <b>${esc(market.question)}</b>`,
    `👥 <b>${market.traderCount}</b> of ${totalTraders} top traders`,
    `📊 Holding: <b>${esc(market.outcome)}</b>  |  Price: ${price}¢  |  Odds: <b>${odds}</b>`,
    `💵 Avg position: <b>${avgSize}</b>  (${change})`,
    `🔗 <a href="polymarket://market/${slug}">Open in App</a>  ·  <a href="https://polymarket.com/event/${slug}">View on Web</a>`,
  ].join('\n');
}

// Main export — takes array of market objects from getFilteredMarkets()
// totalTraders should match the leaderboard size used (default 100)
export function formatMarketsMessage(markets = [], totalTraders = 100) {
  if (markets.length === 0) {
    return '📭 <i>No markets currently match the filter criteria.</i>';
  }

  // Group by category, preserving insertion order (already sorted by traderCount)
  const groups = new Map();
  for (const market of markets) {
    const cat = market.category?.trim() || 'Other';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(market);
  }

  const sections = [];

  for (const [category, categoryMarkets] of groups) {
    const emoji = categoryEmoji(category);
    const header = `${emoji} <b>${esc(category.toUpperCase())}</b>`;
    const body = categoryMarkets.map((m) => formatMarket(m, totalTraders)).join('\n\n');
    sections.push(`${header}\n\n${body}`);
  }

  const divider = '─'.repeat(32);
  const disclaimer = '⚠️ <i>This is not financial advice. This shows what top traders are doing.</i>';

  return `${sections.join('\n\n' + divider + '\n\n')}\n\n${divider}\n${disclaimer}`;
}

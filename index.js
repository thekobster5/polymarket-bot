import TelegramBot from 'node-telegram-bot-api';
import cron from 'node-cron';
import dotenv from 'dotenv';
import { getFilteredMarkets } from './polymarket.js';
import { formatMarketsMessage } from './formatter.js';
import { purgeExpired, filterUnseen, markSeen, reset as resetSeen } from './seen-markets.js';

dotenv.config();

const { TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID } = process.env;

if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHAT_ID) {
  console.error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID in .env');
  process.exit(1);
}

const ALLOWED_CHAT_ID = String(TELEGRAM_CHAT_ID);
const bot = new TelegramBot(TELEGRAM_BOT_TOKEN, { polling: true });

// category string passed to getFilteredMarkets(); null = all markets
// '__sports__' is a special sentinel handled in fetchAndSend
const COMMAND_CATEGORY = {
  sports:   '__sports__',
  nfl:      'nfl',
  nba:      'nba',
  mlb:      'mlb',
  nhl:      'nhl',
  golf:     'golf',
  tennis:   'tennis',
  worldcup: 'world cup',
  cfb:      'college football',
  cbb:      'college basketball',
  other:    'other',
  all:      null,
};

// Categories considered "sports" for the /sports command
const SPORTS_CATEGORIES = new Set([
  'nfl', 'nba', 'mlb', 'nhl', 'worldcup', 'soccer',
  'golf', 'tennis', 'mma', 'ncaa',
  'college football', 'college basketball',
]);

// Plain-text triggers → command key
const TEXT_TRIGGERS = [
  { re: /\bnfl\b/i,                                  key: 'nfl' },
  { re: /\bnba\b/i,                                  key: 'nba' },
  { re: /\bmlb\b/i,                                  key: 'mlb' },
  { re: /\bnhl\b/i,                                  key: 'nhl' },
  { re: /\bgolf\b/i,                                 key: 'golf' },
  { re: /\btennis\b/i,                               key: 'tennis' },
  { re: /\bworld[\s-]?cup\b/i,                      key: 'worldcup' },
  { re: /\bcollege[\s-]?football\b/i,               key: 'cfb' },
  { re: /\bcollege[\s-]?basketball\b|\bncaab\b/i,   key: 'cbb' },
  { re: /\bpolitics\b|\bweather\b|\bculture\b/i,    key: 'other' },
  { re: /\bsports\b/i,                              key: 'sports' },
];

const HELP_TEXT = `\
🤖 <b>Polymarket Tracker Bot</b>

Surfaces markets where <b>3+ traders</b> from the combined weekly + monthly \
leaderboards hold the same position, price ≤ 0.70 (70¢), and the market is still open.

<b>Sport commands</b>
/nfl — NFL
/nba — NBA
/mlb — MLB
/nhl — NHL
/golf — Golf
/tennis — Tennis
/worldcup — World Cup / Soccer
/cfb — College Football (NCAAFB)
/cbb — College Basketball (NCAAB)
/sports — All sports combined
/all — Every category (sports + politics, crypto, etc.)

<b>Utility</b>
/reset — Clear alert history so all markets can be re-sent
/help — Show this message

<b>Tip:</b> You can also just type <b>nfl</b>, <b>nba</b>, <b>world cup</b>, etc.

Auto-scan runs every <b>4 hours</b> and alerts you only when new markets appear.

<b>Filters applied:</b> 3+ top traders on same side · odds -200 or longer · resolves within 30 days (no season-long futures)`;

// ── Telegram helpers ──────────────────────────────────────────────────────────

const SEND_OPTS = { parse_mode: 'HTML', disable_web_page_preview: true };
const MAX_LEN   = 4096;

async function sendLong(chatId, text, opts = SEND_OPTS) {
  if (text.length <= MAX_LEN) {
    return bot.sendMessage(chatId, text, opts);
  }
  const chunks = [];
  let current  = '';
  for (const block of text.split('\n\n')) {
    if ((current + block).length > MAX_LEN - 2) {
      if (current) chunks.push(current.trim());
      current = block;
    } else {
      current += (current ? '\n\n' : '') + block;
    }
  }
  if (current) chunks.push(current.trim());
  for (const chunk of chunks) {
    await bot.sendMessage(chatId, chunk, opts);
  }
}

// ── Deduplication: one entry per conditionId, keep highest traderCount ────────

function deduplicateByConditionId(markets) {
  const map = new Map();
  for (const m of markets) {
    const existing = map.get(m.conditionId);
    if (!existing || m.traderCount > existing.traderCount) {
      map.set(m.conditionId, m);
    }
  }
  return [...map.values()];
}

// ── Core fetch-and-send logic ─────────────────────────────────────────────────

async function fetchAndSend(chatId, categoryKey) {
  const category = COMMAND_CATEGORY[categoryKey] ?? null;
  const label    = categoryKey.toUpperCase();
  const isSports = category === '__sports__';

  await bot.sendMessage(chatId, `🔍 Scanning Polymarket${isSports ? ' — SPORTS' : category ? ` — ${label}` : ' (all markets)'}…`);

  // /all shows every category; everything else is sports-only
  const isAll      = categoryKey === 'all';
  const sportsOnly = !isAll;

  // All commands use the combined weekly + monthly pool
  const periods = ['weekly', 'monthly'];

  let markets;
  try {
    markets = await getFilteredMarkets(isSports ? null : category, { sportsOnly, periods });
    if (isSports) {
      markets = markets.filter((m) => SPORTS_CATEGORIES.has(m.category));
    }
  } catch (err) {
    console.error(`[bot] fetch error [${label}]:`, err.message);
    await bot.sendMessage(chatId, '⚠️ Polymarket API is unavailable, try again in a few minutes.');
    return;
  }

  // Step 4: deduplicate within this scan (one entry per conditionId)
  markets = deduplicateByConditionId(markets);

  // Step 2 & 5: remove markets already alerted in the last 24 hours
  purgeExpired();
  const fresh = filterUnseen(markets);

  if (!fresh.length) {
    await bot.sendMessage(chatId, '📭 No new markets since your last alert. Use /reset to re-send all.');
    return;
  }

  // Send, then immediately mark as seen (Step 3)
  await sendLong(chatId, formatMarketsMessage(fresh));
  markSeen(fresh);
}

// ── Guard: ignore messages from outside the allowed chat ─────────────────────

function fromAllowedChat(msg) {
  return String(msg.chat.id) === ALLOWED_CHAT_ID;
}

// ── Command handlers ──────────────────────────────────────────────────────────

bot.onText(/^\/(?:start|help)$/i, (msg) => {
  if (!fromAllowedChat(msg)) return;
  bot.sendMessage(msg.chat.id, HELP_TEXT, SEND_OPTS);
});

// /reset — clear seen-markets.json
bot.onText(/^\/reset$/i, (msg) => {
  if (!fromAllowedChat(msg)) return;
  resetSeen();
  bot.sendMessage(msg.chat.id, '🔄 Alert history cleared. The next scan or command will re-send all matching markets.', SEND_OPTS);
});

for (const key of Object.keys(COMMAND_CATEGORY)) {
  bot.onText(new RegExp(`^\\/${key}$`, 'i'), async (msg) => {
    if (!fromAllowedChat(msg)) return;
    await fetchAndSend(msg.chat.id, key);
  });
}

// Plain-text trigger matching (non-command messages)
bot.on('message', async (msg) => {
  if (!fromAllowedChat(msg)) return;
  const text = msg.text ?? '';
  if (text.startsWith('/') || !text.trim()) return;

  for (const { re, key } of TEXT_TRIGGERS) {
    if (re.test(text)) {
      await fetchAndSend(msg.chat.id, key);
      return;
    }
  }
});

// ── Cron: scan every 4 hours, alert only on new unseen markets ───────────────

cron.schedule('0 */4 * * *', async () => {
  console.log('[cron] Starting scheduled scan…');

  purgeExpired();

  let markets;
  try {
    markets = await getFilteredMarkets(null, { sportsOnly: true, periods: ['weekly', 'monthly'] });
  } catch (err) {
    console.error('[cron] fetch error:', err.message);
    return;
  }

  // Deduplicate then filter out already-seen markets
  const fresh = filterUnseen(deduplicateByConditionId(markets));

  if (!fresh.length) {
    console.log('[cron] No new markets.');
    return;
  }

  console.log(`[cron] ${fresh.length} new markets — sending alert.`);
  const header = `🤖 <b>Scheduled Scan — ${fresh.length} new market${fresh.length > 1 ? 's' : ''} detected</b>\n`;
  await sendLong(ALLOWED_CHAT_ID, header + formatMarketsMessage(fresh));
  markSeen(fresh);
});

// ── Startup ───────────────────────────────────────────────────────────────────

bot.on('polling_error', (err) => console.error('[polling]', err.message));

purgeExpired(); // clean stale entries on startup
console.log(`[bot] Running — listening for chat ID ${ALLOWED_CHAT_ID}`);

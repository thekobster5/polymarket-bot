import { readFileSync, writeFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FILE       = resolve(__dirname, 'seen-markets.json');
const EXPIRY_MS  = 24 * 60 * 60 * 1000; // 24 hours

function load() {
  try {
    return JSON.parse(readFileSync(FILE, 'utf8'));
  } catch {
    return {}; // missing or corrupt file → start fresh
  }
}

function save(data) {
  writeFileSync(FILE, JSON.stringify(data, null, 2));
}

// Remove entries older than 24 hours
export function purgeExpired() {
  const data   = load();
  const cutoff = Date.now() - EXPIRY_MS;
  let changed  = false;
  for (const [id, entry] of Object.entries(data)) {
    if (entry.seenAt < cutoff) { delete data[id]; changed = true; }
  }
  if (changed) save(data);
}

// Return only markets whose conditionId is NOT in the seen list
export function filterUnseen(markets) {
  const data = load();
  return markets.filter((m) => !(m.conditionId in data));
}

// Record markets as seen (call after sending an alert)
export function markSeen(markets) {
  const data = load();
  for (const m of markets) {
    data[m.conditionId] = {
      slug:     m.slug,
      question: String(m.question).slice(0, 100),
      seenAt:   Date.now(),
    };
  }
  save(data);
}

// Wipe everything — used by /reset
export function reset() {
  save({});
}

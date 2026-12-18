/** Escapes text for HTML. Everything from Discord or the bot goes through this. */
export const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const num = (n) => Number(n ?? 0).toLocaleString();

/** "5 minutes ago", or for a time still to come, "in 5 minutes". */
export function ago(ms) {
  if (!ms) return 'never';
  const diff = Math.round((Date.now() - ms) / 1000);
  const s = Math.abs(diff);
  if (s < 45) return diff < 0 ? 'any moment now' : 'just now';
  const say = (text) => (diff < 0 ? `in ${text}` : `${text} ago`);
  for (const [name, size] of [['day', 86400], ['hour', 3600], ['minute', 60]]) {
    if (s >= size) {
      const n = Math.round(s / size);
      return say(`${n} ${name}${n === 1 ? '' : 's'}`);
    }
  }
  return say(`${s} seconds`);
}

export const dateTime = (ms) => new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function duration(ms) {
  if (ms == null) return 'Live';
  const total = Math.floor(ms / 1000);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

export function hours(ms) {
  const h = ms / 3_600_000;
  return h >= 10 ? `${Math.round(h)} h` : h >= 1 ? `${h.toFixed(1)} h` : `${Math.round(ms / 60_000)} min`;
}

/** The last `n` days as YYYY-MM-DD (UTC, as the bot records them), oldest first. */
export function lastDays(n) {
  const out = [];
  const today = Date.now();
  for (let i = n - 1; i >= 0; i--) out.push(new Date(today - i * 86_400_000).toISOString().slice(0, 10));
  return out;
}

export const initials = (name) =>
  String(name ?? '?')
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 3)
    .toUpperCase();

/** Longer than this, a message stays until it's clicked: a setup reply with notes takes longer to read than a toast lasts. */
const LONG_TOAST = 140;

/** Shows a message at the bottom of the page. Short ones go away on their own; any closes when clicked. */
export function toast(message, bad = false) {
  const box = document.getElementById('toast');
  const el = document.createElement('div');
  el.textContent = message;
  el.title = 'Click to close';
  el.className = `${bad ? 'bad' : ''}${message.length > LONG_TOAST ? ' stays' : ''}`.trim();
  el.addEventListener('click', () => el.remove());
  box.append(el);
  if (message.length <= LONG_TOAST) setTimeout(() => el.remove(), bad ? 7000 : 4000);
}

/** Color int from a log entry -> CSS hex. */
export const hex = (color) => (color == null ? 'var(--border)' : `#${Number(color).toString(16).padStart(6, '0')}`);

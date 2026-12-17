import { GatewayIntentBits } from 'discord.js';
import { COLORS, logEvent } from '../utils/logging.js';
import { refuse } from '../utils/refused.js';
import { isOptedOut, levelImports } from '../utils/store.js';
import { applyRewards, levelFromXp, levelSettings, levelsIn, MERGE_MODES, mergeXp, saveLevelsNow, storeXp, xpAtLevel } from './levels.js';

// Levels brought over from another bot as a spreadsheet (CSV) export, from the control panel. The file is
// previewed first (nothing changes), then applied; the latest import can be undone in one step. Members who
// opted out, bots and people no longer in the server are skipped.

const MAX_ROWS = 50_000;
const MAX_LEVEL = 1000;
const MAX_XP = 100_000_000; // as /levels setxp
const PREVIEW_MS = 30 * 60_000;
const ID = /^\d{17,20}$/;
// Header names each column may have (case and spaces don't matter).
const HEADERS = {
  id: /^(discord|user|member)?[ _-]?id$/i,
  xp: /^(total[ _-]?)?(xp|exp|experience|score|points)$/i,
  level: /^(level|lvl|lv)$/i,
};
const IMPORT_BASES = { level: 'Keep their level', xp: 'Keep their total XP' };

const previews = new Map(); // guild ID -> { at, by, basis, mode, sheet, expiresAt, summary }

/** One line of a CSV (or semicolon or tab separated) file, honouring quotes. */
function splitLine(line, sep) {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') cell += line[++i];
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) cells.push(cell.trim()), (cell = '');
    else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

/** A whole number in a cell, allowing thousands separators ("12,345", "12 345"), or null. */
function count(cell) {
  const text = String(cell ?? '').replace(/[\s,_']/g, '');
  return /^\d{1,12}$/.test(text) ? Number(text) : null;
}

/**
 * Reads a spreadsheet export: one row per member with their Discord user ID and their XP, level or both.
 * With a header row the columns can be in any order ("id", "xp", "level"); without one, it's the user ID,
 * then XP, then optionally level. Returns { rows: Map(userId -> { xp, level }), invalid, duplicates, hasXp, hasLevel }.
 */
function parseLevelSheet(text) {
  const lines = String(text ?? '')
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) refuse('That file is empty.');
  const sep = [',', ';', '\t'].map((s) => [s, splitLine(lines[0], s).length]).sort((a, b) => b[1] - a[1])[0][0];

  const first = splitLine(lines[0], sep);
  let cols;
  if (!first.some((c) => ID.test(c))) {
    const find = (re) => first.findIndex((c) => re.test(c));
    cols = { id: find(HEADERS.id), xp: find(HEADERS.xp), level: find(HEADERS.level) };
    if (cols.id < 0) refuse('I couldn\'t find a column of Discord user IDs. Name it "id" or "user_id".');
    if (cols.xp < 0 && cols.level < 0) refuse('I couldn\'t find a column of XP or levels. Name it "xp" or "level".');
    lines.shift();
  } else {
    const id = first.findIndex((c) => ID.test(c));
    const numbers = first.map((c, i) => (i !== id && count(c) !== null ? i : -1)).filter((i) => i >= 0);
    cols = { id, xp: numbers[0] ?? -1, level: numbers[1] ?? -1 };
    if (cols.xp < 0) refuse('Each row needs a user ID and their XP. Or add a header row naming the columns ("id", "xp", "level").');
  }
  if (lines.length > MAX_ROWS) refuse(`That file has ${lines.length.toLocaleString()} rows; the most is ${MAX_ROWS.toLocaleString()}.`);

  const rows = new Map();
  let invalid = 0;
  let duplicates = 0;
  for (const line of lines) {
    const cells = splitLine(line, sep);
    const userId = cells[cols.id] ?? '';
    const xp = cols.xp >= 0 ? count(cells[cols.xp]) : null;
    const level = cols.level >= 0 ? count(cells[cols.level]) : null;
    if (!ID.test(userId) || (xp === null && level === null) || xp > MAX_XP || level > MAX_LEVEL) {
      invalid++;
      continue;
    }
    if (rows.has(userId)) duplicates++;
    rows.set(userId, { xp, level });
  }
  if (!rows.size) refuse("None of the rows had a Discord user ID and a number I could read.");
  return { rows, invalid, duplicates, hasXp: cols.xp >= 0, hasLevel: cols.level >= 0 };
}

/** The XP a row stands for here. "level" keeps the level they had (at its start); "xp" keeps their total. */
function incomingXp({ xp, level }, basis) {
  if (basis === 'xp') return xp ?? xpAtLevel(level);
  return level !== null ? xpAtLevel(level) : xp;
}

/** Everyone in the server, or null if the bot can't list members (no Server Members Intent). */
async function memberList(guild) {
  if (!guild.client.options.intents.has(GatewayIntentBits.GuildMembers)) return null;
  return guild.members.fetch({ time: 30_000 }).catch(() => null);
}

/** What an import would change, worked out against everyone's XP right now. */
function planImport(guild, sheet, basis, mode, members) {
  const levels = levelsIn(guild.id);
  const skipped = { optedOut: 0, notInServer: 0, bots: 0, unchanged: 0 };
  const changes = [];
  for (const [userId, row] of sheet.rows) {
    if (isOptedOut(guild.id, userId)) skipped.optedOut++;
    else if (members && !members.has(userId)) skipped.notInServer++;
    else if (members?.get(userId).user.bot) skipped.bots++;
    else {
      const before = levels[userId]?.xp ?? 0;
      const after = Math.min(MAX_XP, mergeXp(before, incomingXp(row, basis), mode));
      if (after === before) skipped.unchanged++;
      else changes.push({ userId, before, after, had: userId in levels });
    }
  }
  return { changes, skipped };
}

const plural = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;

function checkOptions({ basis = 'level', mode = 'higher' }, sheet) {
  if (!Object.hasOwn(IMPORT_BASES, basis)) refuse('Pick whether to keep their level or their total XP.');
  if (!Object.hasOwn(MERGE_MODES, mode)) refuse('Pick how to combine the imported levels with the ones here.');
  // Without a level column there's nothing to keep but XP, and the other way round.
  return { basis: !sheet.hasLevel ? 'xp' : !sheet.hasXp ? 'level' : basis, mode };
}

/**
 * Reads the file and works out what importing it would do, without changing anything. The preview is kept
 * for PREVIEW_MS for applyImport; previewing again replaces it.
 */
export async function previewImport(guild, user, payload) {
  if (typeof payload.text !== 'string' || !payload.text.trim()) refuse('Choose a spreadsheet (CSV) file to import.');
  const sheet = parseLevelSheet(payload.text);
  const { basis, mode } = checkOptions(payload, sheet);
  const members = await memberList(guild);
  const { changes, skipped } = planImport(guild, sheet, basis, mode, members);
  const name = (id) => members?.get(id)?.displayName ?? guild.client.users.cache.get(id)?.username ?? id;
  const now = Date.now();
  const summary = {
    at: now,
    by: user.username,
    expiresAt: now + PREVIEW_MS,
    basis,
    mode,
    rows: sheet.rows.size,
    changes: changes.length,
    ...skipped,
    invalid: sheet.invalid,
    duplicates: sheet.duplicates,
    membersChecked: Boolean(members),
    top: [...changes]
      .sort((a, b) => b.after - a.after)
      .slice(0, 10)
      .map((c) => ({ userId: c.userId, username: name(c.userId), before: c.before, after: c.after, levelBefore: levelFromXp(c.before).level, levelAfter: levelFromXp(c.after).level })),
  };
  previews.set(guild.id, { sheet, basis, mode, expiresAt: summary.expiresAt, summary });

  const notes = [
    skipped.optedOut && `${plural(skipped.optedOut, 'opted-out member')} skipped`,
    skipped.notInServer && `${skipped.notInServer.toLocaleString()} not in the server skipped`,
    skipped.bots && `${plural(skipped.bots, 'bot')} skipped`,
    skipped.unchanged && `${skipped.unchanged.toLocaleString()} unchanged`,
    sheet.invalid && `${plural(sheet.invalid, 'row')} I couldn't read`,
    !members && "I couldn't check who's still in the server, so everyone in the file is included",
  ].filter(Boolean);
  const top = summary.top[0];
  return (
    `Preview: ${plural(changes.length, 'member')} would change (${MERGE_MODES[mode].toLowerCase()}, ${IMPORT_BASES[basis].toLowerCase()}).` +
    (top ? ` Top: ${top.username}, level ${top.levelBefore} → ${top.levelAfter}.` : '') +
    (notes.length ? ` ${notes.join('; ')}.` : '') +
    ' Nothing has changed yet.'
  );
}

/** Applies the previewed import, worked out again against everyone's XP now. Reward roles are optional. */
export async function applyImport(guild, user, { giveRoles = false } = {}) {
  const preview = previews.get(guild.id);
  if (!preview || preview.expiresAt < Date.now()) {
    previews.delete(guild.id);
    refuse('There is nothing to import. Preview the file again first.');
  }
  const members = await memberList(guild);
  const { changes } = planImport(guild, preview.sheet, preview.basis, preview.mode, members);
  if (!changes.length) refuse("Importing the file wouldn't change anyone's level now.");

  const entries = {};
  for (const c of changes) {
    entries[c.userId] = [c.had ? c.before : null, c.after];
    storeXp(guild.id, c.userId, c.after);
  }
  saveLevelsNow();
  levelImports.set(guild.id, { at: Date.now(), by: { id: user.id, username: user.username }, basis: preview.basis, mode: preview.mode, count: changes.length, entries });
  previews.delete(guild.id);

  const rewards = giveRoles && Object.keys(levelSettings(guild.id).rewards).length > 0;
  if (rewards) giveRewards(guild, changes, members).catch((err) => console.error(`Level import rewards (${guild.id}):`, err));
  return `Imported: ${plural(changes.length, 'member')}'s levels changed.` + (rewards ? ' Reward roles are being given in the background; the log channel gets a note when it\'s done.' : '') + ' You can undo this import.';
}

/** Gives the reward roles due to everyone an import moved up a level, one at a time. */
async function giveRewards(guild, changes, members) {
  let given = 0;
  for (const c of changes) {
    const level = levelFromXp(c.after).level;
    if (level <= levelFromXp(c.before).level) continue;
    const member = members?.get(c.userId) ?? (await guild.members.fetch(c.userId).catch(() => null));
    if (member && (await applyRewards(member, level)).length) given++;
  }
  await logEvent(guild, { title: 'Level import: reward roles given', color: COLORS.info, description: `${plural(given, 'member')} got reward roles for their imported level.` });
}

export function cancelImport(guild) {
  if (!previews.delete(guild.id)) refuse('There is no preview to cancel.');
  return 'Preview cancelled. Nothing was imported.';
}

/**
 * Undoes the latest import. XP earned since is kept: each member loses only what the import gave them (or
 * gets back what it took away). Reward roles given stay.
 */
export function undoImport(guild) {
  const last = levelImports.get(guild.id);
  if (!last) refuse('There is no import to undo.');
  const levels = levelsIn(guild.id);
  let restored = 0;
  for (const [userId, [before, after]] of Object.entries(last.entries)) {
    if (!(userId in levels)) continue;
    const xp = Math.max(0, levels[userId].xp - (after - (before ?? 0)));
    storeXp(guild.id, userId, before === null && xp === 0 && !levels[userId].claimed ? null : xp);
    restored++;
  }
  saveLevelsNow();
  levelImports.delete(guild.id);
  return `Undone: ${plural(restored, 'member')} back to their levels from before the import, plus any XP earned since. Reward roles already given stay.`;
}

/** For the control panel: the preview waiting to be applied, and the import that can be undone. */
export function importStatus(guild) {
  const preview = previews.get(guild.id);
  const last = levelImports.get(guild.id);
  return {
    preview: preview && preview.expiresAt > Date.now() ? preview.summary : null,
    last: last ? { at: last.at, by: last.by.username, basis: last.basis, mode: last.mode, count: last.count } : null,
    modes: MERGE_MODES,
    bases: IMPORT_BASES,
  };
}

/** A member opted out: takes them out of the waiting preview and the undo record. */
export function forgetImported(guildId, userId) {
  previews.get(guildId)?.sheet.rows.delete(userId);
  const last = levelImports.get(guildId);
  if (last && userId in last.entries) {
    delete last.entries[userId];
    levelImports.set(guildId, last);
  }
}

import { Events, PermissionFlagsBits } from 'discord.js';
import { COLORS, logEvent } from '../utils/logging.js';
import { refuse, Refused } from '../utils/refused.js';
import { ephemeral, notice } from '../utils/replies.js';
import { isOptedOut } from '../utils/store.js';
import { levelFromXp, levelSettings, levelsIn, markClaimed, MAX_LEVEL, MAX_XP, MERGE_MODES, mergeXp, setXp, xpAtLevel } from './levels.js';

// /claim-level: a member brings their level over from another level bot, once. They run that bot's rank
// command where the bot can see it; the reply (sent by the real bot, to that member's command) is the signal.
// The numbers come from the other bot's own leaderboard, since its rank cards are pictures: MEE6's public one,
// and Tatsu's and Amari's through their APIs with the operator's keys (.env). Each server turns this on with
// /levels claims or in the control panel, and picks how a claimed level is combined with the one here.

const WAIT_MS = 2 * 60_000;
const MAX_PAGES = 20; // MEE6 leaderboards: 1,000 members a page

const SOURCES = {
  mee6: { name: 'MEE6', botId: '159985870458322944', rank: "MEE6's `/rank`", read: readMee6 },
  tatsu: { name: 'Tatsu', botId: '172002275412279296', rank: "Tatsu's `/rank` (or `t!rank`)", key: 'TATSU_API_KEY', read: readTatsu },
  amari: { name: 'Amari', botId: '339254240012664832', rank: "Amari's `/rank`", key: 'AMARI_API_KEY', read: readAmari },
};
export const CLAIM_SOURCES = Object.fromEntries(Object.entries(SOURCES).map(([k, s]) => [k, s.name]));
/** Whether a source can be read: Tatsu and Amari need the operator's API key. */
const ready = (key) => !SOURCES[key].key || Boolean(process.env[SOURCES[key].key]);
/** For the control panel: which bots members can claim from on this bot. */
export const claimSources = () => Object.entries(SOURCES).map(([key, s]) => ({ key, name: s.name, ready: ready(key) }));

const pending = new Map(); // "guildId:userId" -> { source, channelId, interaction, timer }
const claiming = new Set(); // "guildId:userId" while a claim is being looked up and applied, so it can't run twice

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { 'User-Agent': 'DaemonBot (Discord bot)', ...headers }, signal: AbortSignal.timeout(15_000) });
  if (res.status === 429) refuse('That bot is busy right now. Try again in a minute.');
  return { status: res.status, body: res.ok ? await res.json() : null };
}

/** MEE6: its public leaderboard. Its XP is the same as here (same level curve), so it carries over exactly. */
async function readMee6(guildId, userId) {
  for (let page = 0; page < MAX_PAGES; page++) {
    const { status, body } = await getJson(`https://mee6.xyz/api/plugins/levels/leaderboard/${guildId}?limit=1000&page=${page}`);
    if (status === 401 || status === 403) refuse("This server's MEE6 leaderboard is private, so I can't read it. An admin can make it public in MEE6's dashboard (Leaderboard settings).");
    if (status === 404) refuse("MEE6 doesn't have a leaderboard for this server.");
    if (!body) refuse("I couldn't reach MEE6's leaderboard. Try again later.");
    const players = body.players ?? [];
    const found = players.find((p) => p.id === userId);
    if (found) return { xp: Number(found.xp), level: Number(found.level), incoming: Number(found.xp) };
    if (players.length < 1000) break;
  }
  refuse("You're not on MEE6's leaderboard for this server.");
}

/** Tatsu: a member's all-time server score, which counts as XP here (Tatsu's API gives no level). */
async function readTatsu(guildId, userId) {
  const { status, body } = await getJson(`https://api.tatsu.gg/v1/guilds/${guildId}/rankings/members/${userId}/all`, { Authorization: process.env.TATSU_API_KEY });
  if (status === 404) refuse("You're not on Tatsu's leaderboard for this server.");
  if (!body) refuse("I couldn't reach Tatsu. Try again later.");
  return { xp: Number(body.score), level: null, incoming: Number(body.score) };
}

/** Amari: its levels climb differently, so the member keeps their Amari level (at its start). */
async function readAmari(guildId, userId) {
  const { status, body } = await getJson(`https://amaribot.com/api/v1/guild/${guildId}/member/${userId}`, { Authorization: process.env.AMARI_API_KEY });
  if (status === 404) refuse("You're not on Amari's leaderboard for this server.");
  if (!body) refuse("I couldn't reach Amari. Try again later.");
  const level = Number(body.level);
  // Held to this bot's top level, so an odd answer can't make xpAtLevel count for ages.
  const incoming = Number.isInteger(level) && level >= 0 ? xpAtLevel(Math.min(level, MAX_LEVEL)) : NaN;
  return { xp: Number(body.exp), level, incoming };
}

/** Which source to use: the one asked for, or the only one of them in the server. */
async function pickSource(guild, asked) {
  if (asked) {
    if (!(await guild.members.fetch(SOURCES[asked].botId).catch(() => null))) refuse(`${SOURCES[asked].name} isn't in this server.`);
    return asked;
  }
  const here = [];
  for (const key of Object.keys(SOURCES)) if (await guild.members.fetch(SOURCES[key].botId).catch(() => null)) here.push(key);
  if (!here.length) refuse(`None of the level bots I can read (${Object.values(CLAIM_SOURCES).join(', ')}) are in this server.`);
  if (here.length > 1) refuse(`This server has ${here.map((k) => SOURCES[k].name).join(' and ')}. Choose one with the \`from\` option.`);
  return here[0];
}

/** /claim-level: checks, then waits WAIT_MS for the member's rank command in this channel. */
export async function startClaim(interaction) {
  const { guild, user } = interaction;
  try {
    const settings = levelSettings(guild.id);
    if (!settings.enabled) refuse('Levels are turned off in this server.');
    if (!settings.claim.enabled) refuse("Bringing levels over from other bots isn't turned on in this server. An admin can turn it on with `/levels claims`.");
    if (isOptedOut(guild.id, user.id)) refuse("You've opted out of statistics in this server, so you don't have a level here.");
    const claimed = levelsIn(guild.id)[user.id]?.claimed;
    if (claimed) refuse(`You already brought your level over from ${SOURCES[claimed.from]?.name ?? claimed.from} on <t:${Math.floor(claimed.at / 1000)}:D>. It can be done once.`);
    if (claiming.has(`${guild.id}:${user.id}`)) refuse("I'm bringing your level over right now. It'll be done in a moment.");
    const key = await pickSource(guild, interaction.options.getString('from'));
    if (!ready(key)) refuse(`Reading levels from ${SOURCES[key].name} needs an API key that this bot's operator hasn't added.`);
    if (!interaction.channel?.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.ViewChannel)) refuse("I can't see this channel. Run this where I can read messages.");

    const id = `${guild.id}:${user.id}`;
    clearTimeout(pending.get(id)?.timer);
    const timer = setTimeout(() => {
      if (pending.get(id)?.interaction !== interaction) return;
      pending.delete(id);
      interaction.editReply(notice("Time's up: I didn't see your rank. Run `/claim-level` again when you're ready.", { tone: 'warn' })).catch(() => {});
    }, WAIT_MS);
    timer.unref?.();
    pending.set(id, { source: key, channelId: interaction.channelId, interaction, timer });
    const mode = MERGE_MODES[settings.claim.mode].toLowerCase();
    return interaction.reply(
      ephemeral(`Now run ${SOURCES[key].rank} in this channel within 2 minutes. When ${SOURCES[key].name} answers, I'll look up your level there and bring it over (${mode}). This can be done once.`, 'info'),
    );
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    return interaction.reply(ephemeral(err.message));
  }
}

/** The member whose command a bot message answers: a slash command's user, or the author of the message it replies to. */
function answeredUser(message) {
  if (message.interactionMetadata?.user) return message.interactionMetadata.user.id;
  const ref = message.reference?.messageId && message.channel.messages.cache.get(message.reference.messageId);
  return ref && !ref.author.bot ? ref.author.id : null;
}

async function finishClaim(message, userId, claim) {
  const { guild } = message;
  const source = SOURCES[claim.source];
  const reply = (text, tone) => claim.interaction.editReply(notice(text, { tone })).catch(() => {});
  try {
    const member = await guild.members.fetch(userId).catch(() => null);
    if (!member) refuse("You're not in this server anymore.");
    if (isOptedOut(guild.id, userId)) refuse("You've opted out of statistics in this server.");
    if (levelsIn(guild.id)[userId]?.claimed) refuse('You already brought your level over.');
    const found = await source.read(guild.id, userId);
    if (!Number.isFinite(found.incoming) || found.incoming < 0) refuse(`${source.name} gave back something I couldn't read.`);
    const { mode } = levelSettings(guild.id).claim;
    const before = levelsIn(guild.id)[userId]?.xp ?? 0;
    const levelBefore = levelFromXp(before).level;
    const level = await setXp(member, Math.min(MAX_XP, mergeXp(before, Math.min(found.incoming, MAX_XP), mode)), null);
    markClaimed(guild.id, userId, { from: claim.source, at: Date.now(), xp: found.xp, level: found.level });
    const there = found.level !== null ? `level ${found.level} (${found.xp.toLocaleString()} XP)` : `${found.xp.toLocaleString()} XP`;
    await reply(`Found ${there} on ${source.name}. Your level here ${level === levelBefore ? `stays at ${level}` : `is now **${level}**`} (${MERGE_MODES[mode].toLowerCase()}).`, 'success');
    await logEvent(guild, {
      title: 'Level brought over from another bot',
      color: COLORS.info,
      user: member.user,
      fields: [
        { name: 'From', value: `${source.name}: ${there}`, inline: true },
        { name: 'Level here', value: `${levelBefore} → ${level}`, inline: true },
      ],
    });
  } catch (err) {
    if (!(err instanceof Refused)) console.error(`Level claim (${guild.id}):`, err);
    await reply(err instanceof Refused ? err.message : `Something went wrong reading ${source.name}. Try \`/claim-level\` again later.`, 'error');
  }
}

export function registerLevelClaims(client) {
  client.on(Events.MessageCreate, (message) => {
    if (!pending.size || !message.inGuild() || !message.author.bot || message.webhookId) return;
    const userId = answeredUser(message);
    const id = `${message.guildId}:${userId}`;
    const claim = userId && pending.get(id);
    // Only the real bot (by its account ID), answering this member, in the channel they claimed in.
    if (!claim || claim.channelId !== message.channelId || message.author.id !== SOURCES[claim.source].botId) return;
    pending.delete(id);
    clearTimeout(claim.timer);
    if (claiming.has(id)) return;
    claiming.add(id);
    finishClaim(message, userId, claim).finally(() => claiming.delete(id));
  });
}

import { api, sendCommand } from './api.js';
import { chart, rankTable } from './charts.js';
import { ago, dateTime, duration, esc, hex, hours, lastDays, num, toast } from './util.js';

// ---------------------------------------------------------------------------
//   Shared pieces
// ---------------------------------------------------------------------------

const loading = '<div class="empty">Loading…</div>';

function offlineBanner(bot) {
  if (bot?.online) return '';
  return `<div class="banner warn">The bot is offline${bot?.lastSeen ? ` (last seen ${esc(ago(bot.lastSeen))})` : ''}. What you see is from then, and changes are applied when it's back.</div>`;
}

/**
 * Whether the server still has to accept the terms: it's locked now, or it's an older server that has to
 * accept by the end of its grace period (`required` while still `accepted`). Older bots don't send `required`.
 */
const termsDue = (terms) => terms?.accepted === false || terms?.required === true;

/** An older server in its grace period: everything works until `graceUntil`, then it locks like a new one. */
function termsBanner(guild) {
  const t = guild.settings?.terms;
  if (!t?.required || t.accepted === false || !t.graceUntil) return '';
  return `<div class="banner warn">Accept the Terms of Service and Privacy Policy by ${esc(dateTime(t.graceUntil))} (${esc(ago(t.graceUntil))}). After that, the bot's commands and this panel lock until someone does. <a href="#/g/${esc(guild.id)}/terms">Read and accept them</a></div>`;
}

/** The notices at the top of a server's pages. */
const notices = (guild) => offlineBanner(guild.bot) + termsBanner(guild);

const option = (value, label, selected) => `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`;

function channelOptions(guild, selected, none = 'Off') {
  let html = option('', none, !selected);
  let category;
  for (const c of guild.channels) {
    if (c.category !== category) {
      if (category !== undefined) html += '</optgroup>';
      category = c.category;
      html += `<optgroup label="${esc(category ?? 'No category')}">`;
    }
    html += option(c.id, `#${c.name}`, c.id === selected);
  }
  return html + (category !== undefined ? '</optgroup>' : '');
}

const channelName = (guild, id) => {
  const c = guild.channels.find((ch) => ch.id === id);
  return c ? `#${c.name}` : id === '(other)' ? 'Other' : id ? 'a deleted channel' : 'none';
};

/** Runs a panel change with its button disabled, then calls `after`. */
async function act(button, guildId, type, payload, after) {
  const label = button?.textContent;
  if (button) {
    button.disabled = true;
    button.textContent = 'Waiting for the bot…';
  }
  try {
    toast(await sendCommand(guildId, type, payload));
    await after?.();
  } catch (err) {
    toast(err.message, true);
  } finally {
    if (button?.isConnected) {
      button.disabled = false;
      button.textContent = label;
    }
  }
}

function logEntry(e) {
  const fields = e.fields?.length
    ? `<div class="fields">${e.fields.map((f) => `<div><b>${esc(f.name)}</b>${esc(f.value)}</div>`).join('')}</div>`
    : '';
  return `<div class="log" style="border-left-color:${hex(e.color)}">
    <div class="meta">${e.user?.avatar ? `<img class="avatar" src="${esc(e.user.avatar)}" alt="">` : ''}
      <span class="title" style="color:var(--text)">${esc(e.title)}</span>
      ${e.user ? `<span>${esc(e.user.tag)}</span>` : ''}<span title="${esc(dateTime(e.at))}">${esc(ago(e.at))}</span></div>
    ${e.description ? `<div class="desc">${esc(e.description)}</div>` : ''}${fields}</div>`;
}

/** Sums stats rows into { metric: { day: total } } and { metric: { key: total } }. */
function aggregate(rows) {
  const byDay = {};
  const byKey = {};
  for (const r of rows) {
    ((byDay[r.metric] ??= {})[r.day] ??= 0);
    byDay[r.metric][r.day] += r.value;
    ((byKey[r.metric] ??= {})[r.key] ??= 0);
    byKey[r.metric][r.key] += r.value;
  }
  return { byDay, byKey };
}

/**
 * The chart's bars, oldest first: { day, length }. The last ~90 days come as one row per day; older
 * stats are rolled into weeks, then months, so each rolled row becomes one wider bar starting on its `day`.
 * `trim` drops the empty days before the first row (for "All time").
 */
function buckets(rows, range, trim = false) {
  const rolled = new Map();
  for (const r of rows) if (r.grain && r.grain !== 'd') rolled.set(r.day, r.length);
  const covered = new Set();
  for (const [day, length] of rolled) {
    for (let i = 0; i < length; i++) covered.add(new Date(Date.parse(day) + i * 86_400_000).toISOString().slice(0, 10));
  }
  const first = trim ? rows.reduce((min, r) => (r.day < min ? r.day : min), lastDays(30)[0]) : '';
  const daily = lastDays(range).filter((day) => day >= first && !covered.has(day)).map((day) => ({ day, length: 1 }));
  return [...[...rolled].map(([day, length]) => ({ day, length })), ...daily].sort((a, b) => a.day.localeCompare(b.day));
}

const daysOnly = (days) => days.map((day) => ({ day, length: 1 }));

/**
 * One value per bucket. Counts in a rolled bucket are its total, so `perDay` divides by its length to keep
 * the scale of the daily bars; members is already an average level and is never divided.
 */
const seriesFor = (byDay, metric, slots, perDay = metric !== 'members') =>
  slots.map(({ day, length }) => {
    const v = byDay[metric]?.[day] ?? 0;
    return perDay && length > 1 ? Math.round((v / length) * 10) / 10 : v;
  });

/** Rolled-up rows keep the top 25 keys of a breakdown and add the rest under "(other)". */
const keyLabel = (key, label = (k) => k) => (key === '(other)' ? 'Other' : label(key));

const ranked = (obj = {}) => Object.entries(obj).sort((a, b) => b[1] - a[1]);

// ---------------------------------------------------------------------------
//   Terms: a server has to accept both documents before it can be set up
// ---------------------------------------------------------------------------

const DOCUMENTS = [
  { key: 'tos', page: 'terms', title: 'Terms of Service' },
  { key: 'privacy', page: 'privacy', title: 'Privacy Policy' },
];

/** The body of one of the site's generated legal pages (terms.html, privacy.html). */
async function legalText(page) {
  const res = await fetch(`${page}.html`, { cache: 'no-cache' });
  if (!res.ok) throw new Error(`Couldn't load the ${page} page. Try reloading.`);
  const doc = new DOMParser().parseFromString(await res.text(), 'text/html');
  const body = doc.querySelector('main') ?? doc.body;
  body.querySelectorAll('script').forEach((s) => s.remove());
  return body.innerHTML;
}

export async function terms(main, ctx) {
  const { guildId } = ctx;
  main.innerHTML = loading;
  const guild = await api(`/api/guilds/${guildId}`);
  const t = guild.settings.terms;
  if (!termsDue(t)) {
    main.innerHTML = `<div class="card"><h2>Terms accepted</h2><p>This server has accepted the Terms of Service and Privacy Policy${t?.by ? ` (${esc(t.by.username)}, ${esc(dateTime(t.acceptedAt))})` : ''}.</p><a class="button" href="#/g/${esc(guildId)}/overview">Go to the server</a></div>`;
    return;
  }
  // An older server still works while it decides; a new one (or an older one past its grace period) is locked.
  const grace = t.accepted !== false;
  const texts = await Promise.all(DOCUMENTS.map((d) => legalText(d.page)));
  let step = 0;

  const draw = () => {
    const doc = DOCUMENTS[step];
    main.innerHTML = `${offlineBanner(guild.bot)}
      <div class="card terms-card">
        <h2>${grace ? `DaemonBot's terms for ${esc(guild.name)}` : `🔒 Before ${esc(guild.name)} can use DaemonBot`}</h2>
        ${grace
          ? `<p>DaemonBot now asks every server to accept its Terms of Service and Privacy Policy, including servers it joined before. ${t.graceUntil
            ? `Everything keeps working until <b>${esc(dateTime(t.graceUntil))}</b> (${esc(ago(t.graceUntil))}); after that the bot's commands and this panel lock until someone accepts.`
            : "Everything keeps working for now, and the bot gives this server 14 days' notice before its commands and this panel lock."}</p>`
          : ''}
        <p>Read the ${step === 0 ? 'Terms of Service, then the Privacy Policy' : 'Privacy Policy'} and agree to ${step === 0 ? 'each' : 'it'}. Declining either one makes the bot leave the server; you can add it again any time.</p>
        <ol class="terms-steps">${DOCUMENTS.map((d, i) => `<li class="${i < step ? 'done' : i === step ? 'active' : ''}">${i < step ? '✓ ' : ''}${d.title}</li>`).join('')}</ol>
        <div class="legal-box legal" id="legalbox" tabindex="0" aria-label="${doc.title}">${texts[step]}</div>
        <p class="muted small" id="scrollhint">Scroll to the end of the ${doc.title} to continue.</p>
        <div class="row">
          <button class="primary" id="agree" disabled>Agree to the ${doc.title}</button>
          <button class="danger" id="decline" disabled>Decline</button>
        </div>
      </div>`;
    const box = main.querySelector('#legalbox');
    const agree = main.querySelector('#agree');
    const decline = main.querySelector('#decline');
    const unlockAtEnd = () => {
      if (box.scrollTop + box.clientHeight < box.scrollHeight - 8) return;
      agree.disabled = false;
      decline.disabled = false;
      main.querySelector('#scrollhint').textContent = `You've reached the end of the ${doc.title}.`;
    };
    box.addEventListener('scroll', unlockAtEnd);
    unlockAtEnd(); // a short document that fits needs no scrolling

    agree.addEventListener('click', () => {
      if (step < DOCUMENTS.length - 1) {
        step += 1;
        draw();
        return;
      }
      act(agree, guildId, 'terms.accept', { tos: true, privacy: true }, () => {
        location.hash = `#/g/${guildId}/overview`;
        location.reload();
      });
    });
    decline.addEventListener('click', () => {
      if (!confirm(`Decline the ${doc.title}? DaemonBot will leave ${guild.name}.`)) return;
      act(decline, guildId, 'terms.decline', { which: doc.key }, () => {
        location.hash = '#/bot';
        location.reload();
      });
    });
  };
  draw();
}

// ---------------------------------------------------------------------------
//   Overview
// ---------------------------------------------------------------------------

export async function overview(main, { guildId }) {
  main.innerHTML = loading;
  const [guild, stats, logs] = await Promise.all([
    api(`/api/guilds/${guildId}`),
    api(`/api/guilds/${guildId}/stats?days=30`),
    api(`/api/guilds/${guildId}/logs?limit=6`),
  ]);
  const days = lastDays(30);
  const { byDay } = aggregate(stats.rows);
  const today = days.at(-1);
  const week = days.slice(-7);
  const sum = (metric, range) => range.reduce((n, d) => n + (byDay[metric]?.[d] ?? 0), 0);
  const openTickets = (guild.tickets.counts.pending ?? 0) + (guild.tickets.counts.active ?? 0);

  const kpi = (label, value, note = '') => `<div class="card kpi"><div class="value">${esc(value)}</div><div class="label">${esc(label)}${note ? ` · ${esc(note)}` : ''}</div></div>`;

  main.innerHTML = `${notices(guild)}
    <div class="grid kpis">
      ${kpi('Members', num(guild.memberCount))}
      ${kpi('Messages today', num(byDay.messages?.[today] ?? 0))}
      ${kpi('Active today', num(byDay.active_users?.[today] ?? 0), 'people')}
      ${kpi('Joined this week', num(sum('joins', week)), `${num(sum('leaves', week))} left`)}
      ${kpi('Open tickets', num(openTickets), `${num(guild.tickets.counts.pending ?? 0)} unclaimed`)}
      ${kpi('Warned members', num(guild.warnings.length))}
    </div>
    <div class="grid" style="margin-top:16px">
      <div class="card"><h2>Messages, last 30 days</h2>${chart({ labels: days, series: [{ name: 'messages', values: seriesFor(byDay, 'messages', daysOnly(days)) }] })}</div>
      <div class="card"><h2>Members</h2>${chart({ labels: days, type: 'line', minZero: false, series: [{ name: 'members', values: seriesFor(byDay, 'members', daysOnly(days)).map((v) => v || null) }] })}</div>
      <div class="card wide"><div class="header-row"><h2>Latest log entries</h2><span class="spacer" style="flex:1"></span><a href="#/g/${esc(guildId)}/logs">All logs →</a></div>
        ${logs.entries.length ? logs.entries.map(logEntry).join('') : '<div class="empty">No log entries yet.</div>'}</div>
    </div>`;
}

// ---------------------------------------------------------------------------
//   Analytics
// ---------------------------------------------------------------------------

export async function analytics(main, { guildId, query }) {
  const RANGES = [[7, '7 days'], [30, '30 days'], [90, '90 days'], [365, '1 year'], [3650, 'All time']];
  const range = RANGES.some(([d]) => d === Number(query.get('days'))) ? Number(query.get('days')) : 30;
  main.innerHTML = loading;
  const [guild, stats] = await Promise.all([api(`/api/guilds/${guildId}`), api(`/api/guilds/${guildId}/stats?days=${range}`)]);
  const slots = buckets(stats.rows, range, range === 3650);
  const labels = slots.map((b) => b.day);
  const spans = slots.map((b) => b.length);
  const rolled = spans.some((n) => n > 1);
  const { byDay, byKey } = aggregate(stats.rows);
  const channelLabel = (id) => channelName(guild, id);
  const plot = (name, metric, extra = {}) => chart({ labels, spans, ...extra, series: [{ name, values: seriesFor(byDay, metric, slots) }] });

  const rangeLinks = RANGES
    .map(([d, label]) => `<a class="button${d === range ? ' primary' : ''}" href="#/g/${esc(guildId)}/analytics?days=${d}">${label}</a>`)
    .join('');

  main.innerHTML = `${notices(guild)}
    <div class="row" style="margin-bottom:16px">${rangeLinks}</div>
    ${rolled ? '<p class="muted small">Stats older than about 90 days are kept as weekly totals, and older than about 400 days as monthly ones. Those show as wider bars giving the average per day, so they line up with the daily ones.</p>' : ''}
    <div class="grid">
      <div class="card wide"><h2>Messages per day</h2>${plot('messages', 'messages', { wide: true })}</div>
      <div class="card"><h2>Active members per day</h2><p class="muted small">Different people who sent at least one message.</p>${plot('people', 'active_users', { type: 'line' })}</div>
      <div class="card"><h2>Member count</h2>${chart({ labels, spans, type: 'line', minZero: false, series: [{ name: 'members', values: seriesFor(byDay, 'members', slots).map((v) => v || null) }] })}</div>
      <div class="card"><h2>Joins and leaves</h2>${chart({ labels, spans, series: [{ name: 'joined', values: seriesFor(byDay, 'joins', slots) }, { name: 'left', values: seriesFor(byDay, 'leaves', slots) }] })}</div>
      <div class="card"><h2>Bot commands used</h2>${plot('commands', 'commands')}</div>
      <div class="card"><h2>Busiest channels</h2>${rankTable(ranked(byKey.messages).map(([id, v]) => [channelLabel(id), v]), { label: 'Channel', value: 'Messages' })}</div>
      <div class="card"><h2>Commands</h2>${rankTable(ranked(byKey.commands).map(([k, v]) => [keyLabel(k, (c) => `/${c}`), v]), { label: 'Command', value: 'Uses' })}</div>
      <div class="card"><h2>Logged events</h2>${rankTable(ranked(byKey.events).map(([k, v]) => [keyLabel(k), v]), { label: 'Event', value: 'Times', limit: 15 })}</div>
      <div class="card"><h2>Songs played</h2>${plot('songs', 'tracks')}</div>
    </div>
    <p class="muted small">Games, voice and each member's activity are on the <a href="#/g/${esc(guildId)}/activity">Activity</a> tab.</p>`;
}

// ---------------------------------------------------------------------------
//   Activity: games, voice and each member, from the bot's trackers
// ---------------------------------------------------------------------------

const trackerOff = (guild, feature, label) =>
  !guild.features[feature]
    ? `${label} is off in the bot's .env.`
    : guild.settings[feature] === false
      ? `${label} is turned off for this server.`
      : null;

/** A row of tiny bars, one per day. */
function sparkline(daily) {
  const max = Math.max(...daily.map((d) => d.count), 1);
  const w = 4;
  const bars = daily
    .map((d, i) => {
      const h = d.count ? Math.max((d.count / max) * 20, 1) : 0;
      return `<rect x="${i * (w + 1)}" y="${20 - h}" width="${w}" height="${h}" class="s1"><title>${esc(d.day)}: ${num(d.count)}</title></rect>`;
    })
    .join('');
  return `<span class="chart"><svg viewBox="0 0 ${daily.length * (w + 1)} 20" style="width:${daily.length * 5}px;height:20px;display:inline-block;vertical-align:middle">${bars}</svg></span>`;
}

function gamesSection(guild) {
  const off = trackerOff(guild, 'gameTracking', 'Game tracking');
  const games = guild.games ?? [];
  if (!games.length) return `<div class="card wide"><h2>Games</h2><div class="empty">${esc(off ?? 'No games recorded yet.')}</div></div>`;
  const members = guild.gameMembers ?? [];
  const playingNow = members.filter((m) => m.playingNow?.length);
  const topPlayers = (g) => (g.topPlayers ?? []).map((p) => `${esc(p.username)} <span class="muted">${esc(hours(p.ms))}</span>`).join(' · ');

  return `
    <div class="card wide"><h2>Games</h2><p class="muted small">From what members show as Playing in Discord. Members who opted out aren't included. Click a game for its top players.${off ? ` ${esc(off)}` : ''}</p>
      <div class="table-wrap"><table><thead><tr><th>Game</th><th class="num">Time played</th><th class="num">Players</th><th class="num">Sessions</th></tr></thead><tbody>${games
        .map((g) => `<tr><td><details><summary>${esc(g.game)}</summary><div class="small" style="margin-top:4px">${topPlayers(g) || '<span class="muted">—</span>'}</div></details></td>
          <td class="num">${esc(hours(g.ms))}</td><td class="num">${num(g.players)}</td><td class="num">${num(g.sessions)}</td></tr>`)
        .join('')}</tbody></table></div></div>
    <div class="card"><h2>Playing now</h2>${playingNow.length
      ? `<div class="table-wrap"><table><tbody>${playingNow.map((m) => `<tr><td>${esc(m.username)}</td><td>${esc(m.playingNow.join(', '))}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">Nobody is playing anything right now.</div>'}</div>
    <div class="card"><h2>Most time in games</h2>${rankTable(members.map((m) => [m.username, m.ms]), { label: 'Member', value: 'Time', format: hours })}</div>`;
}

function voiceSection(guild) {
  const off = trackerOff(guild, 'voiceTracking', 'Voice tracking');
  const voice = guild.voice ?? { channels: [], members: [] };
  if (!voice.channels.length) return `<div class="card wide"><h2>Voice</h2><div class="empty">${esc(off ?? 'No voice time recorded yet.')}</div></div>`;
  const inVoice = voice.members.filter((m) => m.inChannelNow);
  return `
    <div class="card"><h2>Voice channels</h2>${off ? `<p class="muted small">${esc(off)}</p>` : ''}
      <div class="table-wrap"><table><thead><tr><th>Channel</th><th class="num">Time</th><th class="num">Members</th><th class="num">Sessions</th></tr></thead><tbody>${voice.channels
        .map((c) => `<tr><td>🔊 ${esc(c.channelName)}</td><td class="num">${esc(hours(c.ms))}</td><td class="num">${num(c.members)}</td><td class="num">${num(c.sessions)}</td></tr>`)
        .join('')}</tbody></table></div></div>
    <div class="card"><h2>In voice now</h2>${inVoice.length
      ? `<div class="table-wrap"><table><tbody>${inVoice.map((m) => `<tr><td>${esc(m.username)}</td><td>🔊 ${esc(m.inChannelNow)}</td></tr>`).join('')}</tbody></table></div>`
      : '<div class="empty">Nobody is in a voice channel.</div>'}</div>
    <div class="card"><h2>Most time in voice</h2>${rankTable(voice.members.map((m) => [m.username, m.ms]), { label: 'Member', value: 'Time', format: hours })}</div>`;
}

/** Everything known about one member, shown when their row is opened. */
function memberDetail(m, voice, games) {
  const parts = [];
  if (m.daily) parts.push(`<div><b>Messages, last 30 days</b>${sparkline(m.daily)}</div>`);
  if (m.topChannels?.length) parts.push(`<div><b>Most-used channels</b>${m.topChannels.map((c) => `#${esc(c.channelName)} <span class="muted">${num(c.count)}</span>`).join(' · ')}</div>`);
  if (voice?.channels.length) {
    parts.push(`<div><b>Voice</b>${voice.channels
      .map((c) => `🔊 ${esc(c.channelName)} <span class="muted">${esc(hours(c.ms))} · ${num(c.sessions)} sessions · ${esc(c.perWeek)}/week</span>${
        c.with?.length ? `\n<span class="muted small">With: ${c.with.map((w) => `${esc(w.username)} (${esc(hours(w.ms))})`).join(', ')}</span>` : ''}`)
      .join('\n')}</div>`);
  }
  if (games?.games?.length) {
    parts.push(`<div><b>Games</b>${games.games
      .map((g) => `${esc(g.game)} <span class="muted">${esc(hours(g.ms))} · ${num(g.sessions)} sessions · ${esc(g.perWeek)}/week · last ${esc(ago(g.last))}</span>`)
      .join('\n')}</div>`);
  }
  return parts.length
    ? `<div class="log" style="border-left-color:var(--accent);margin-top:6px"><div class="fields" style="grid-template-columns:1fr">${parts.join('')}</div></div>`
    : '<p class="muted small">Nothing else recorded.</p>';
}

function membersSection(guild, query) {
  const off = trackerOff(guild, 'activityTracking', 'Activity tracking');
  const voiceBy = new Map((guild.voice?.members ?? []).map((m) => [m.userId, m]));
  const gamesBy = new Map((guild.gameMembers ?? []).map((m) => [m.userId, m]));

  // Everyone any tracker knows about, most active first.
  const rows = new Map((guild.activity ?? []).map((a) => [a.userId, a]));
  for (const m of [...voiceBy.values(), ...gamesBy.values()]) {
    if (!rows.has(m.userId)) {
      rows.set(m.userId, { userId: m.userId, username: m.username, messages: 0, reactions: 0, activeDaysLast30: 0, last30: 0, voiceMs: voiceBy.get(m.userId)?.ms ?? 0, last: null });
    }
  }
  if (!rows.size) return `<div class="card wide"><h2>Members</h2><div class="empty">${esc(off ?? 'No member activity recorded yet.')}</div></div>`;
  const q = (query.get('member') ?? '').toLowerCase();
  const list = [...rows.values()].filter((m) => !q || m.username.toLowerCase().includes(q));

  return `<div class="card wide"><h2>Members</h2>
    <p class="muted small">Message and reaction counts only, never message text. Click a member for their channels, voice and games.${off ? ` ${esc(off)}` : ''}</p>
    <form class="row" id="membersearch" style="margin-bottom:10px"><input type="search" name="member" placeholder="Find a member…" value="${esc(query.get('member') ?? '')}"><button>Find</button></form>
    ${list.length
      ? `<div class="table-wrap"><table><thead><tr><th>Member</th><th class="num">Messages (30 d)</th><th class="num">Active days (30 d)</th><th class="num">Messages (all)</th><th class="num">Reactions</th><th class="num">Voice</th><th>Last active</th></tr></thead><tbody>${list
          .slice(0, 100)
          .map((m) => `<tr><td><details><summary>${esc(m.username)}</summary>${memberDetail(m, voiceBy.get(m.userId), gamesBy.get(m.userId))}</details></td>
            <td class="num">${num(m.last30)}</td><td class="num">${num(m.activeDaysLast30)}</td><td class="num">${num(m.messages)}</td><td class="num">${num(m.reactions)}</td>
            <td class="num">${m.voiceMs ? esc(hours(m.voiceMs)) : '—'}</td><td>${m.last ? esc(ago(m.last)) : '—'}</td></tr>`)
          .join('')}</tbody></table></div>`
      : '<div class="empty">No member matches that.</div>'}</div>`;
}

export async function activity(main, { guildId, query }) {
  main.innerHTML = loading;
  const guild = await api(`/api/guilds/${guildId}`);
  main.innerHTML = `${notices(guild)}<div class="grid">${membersSection(guild, query)}${voiceSection(guild)}${gamesSection(guild)}</div>`;
  main.querySelector('#membersearch')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = e.target.elements.member.value.trim();
    location.hash = `#/g/${guildId}/activity${value ? `?member=${encodeURIComponent(value)}` : ''}`;
  });
}

// ---------------------------------------------------------------------------
//   Connections: who talks, plays and hangs out with whom
// ---------------------------------------------------------------------------

const pct = (n) => `${Math.round(n * 100)}%`;

/** What a pair's or group's score is made of, skipping parts that are zero. */
function breakdown(x) {
  return [
    x.replies && `${num(x.replies)} replies`,
    x.mentions && `${num(x.mentions)} mentions`,
    x.messages && `${num(x.messages)} messages`,
    x.reactions && `${num(x.reactions)} reactions`,
    x.chats && `${num(x.chats)} back-and-forths`,
    x.voiceMs && `${hours(x.voiceMs)} in voice`,
    x.gameMs && `${hours(x.gameMs)} gaming`,
  ].filter(Boolean).map(esc).join(' · ') || '—';
}

const gameList = (games) => (games ?? []).map((g) => `${esc(g.game)} <span class="muted">${esc(hours(g.ms))}</span>`).join(' · ');

function groupsSection(c, off, groupNo) {
  if (!c.groups.length) {
    return `<div class="card wide"><h2>Groups</h2><div class="empty">${esc(off ?? 'No groups yet. A group is 3 or more members who mostly interact with each other.')}</div></div>`;
  }
  return `<div class="card wide"><h2>Groups</h2>
    <p class="muted small">Members who mostly interact with each other. Tightness is how many of the group's members are connected to each other. Click a group for its members.</p>
    <div class="table-wrap"><table><thead><tr><th>Group</th><th class="num">Members</th><th class="num">Score</th><th class="num">Tightness</th><th>Last active</th></tr></thead><tbody>${c.groups
      .map((g) => `<tr><td><details><summary>Group ${groupNo.get(g.id)} <span class="muted">${esc(g.members.slice(0, 3).map((m) => m.username).join(', '))}${g.size > 3 ? ` +${g.size - 3}` : ''}</span></summary>
          <div class="log" style="border-left-color:var(--accent);margin-top:6px"><div class="fields" style="grid-template-columns:1fr">
            <div><b>Members</b>${g.members.map((m) => `${esc(m.username)} <span class="muted">${num(m.score)}</span>`).join(' · ')}</div>
            <div><b>Together</b>${breakdown(g)}</div>
            ${g.topGames?.length ? `<div><b>Games they play together</b>${gameList(g.topGames)}</div>` : ''}
          </div></div></details></td>
        <td class="num">${num(g.size)}</td><td class="num">${num(g.score)}</td><td class="num">${esc(pct(g.cohesion))}</td><td>${g.last ? esc(ago(g.last)) : '—'}</td></tr>`)
      .join('')}</tbody></table></div></div>`;
}

function pairsSection(c, off) {
  if (!c.pairs.length) return `<div class="card wide"><h2>Strongest pairs</h2><div class="empty">${esc(off ?? 'No connections recorded yet.')}</div></div>`;
  return `<div class="card wide"><h2>Strongest pairs</h2>
    <p class="muted small">Click a pair for what they do together.</p>
    <div class="table-wrap"><table><thead><tr><th>Pair</th><th class="num">Score</th><th>Since</th><th>Last</th></tr></thead><tbody>${c.pairs
      .slice(0, 50)
      .map((p) => `<tr><td><details><summary>${esc(p.a.username)} ↔ ${esc(p.b.username)}</summary>
          <div class="small" style="margin-top:4px">${breakdown(p)}${p.topGames?.length ? `<br>Games: ${gameList(p.topGames)}` : ''}</div></details></td>
        <td class="num">${num(p.score)}</td><td>${p.first ? esc(ago(p.first)) : '—'}</td><td>${p.last ? esc(ago(p.last)) : '—'}</td></tr>`)
      .join('')}</tbody></table></div></div>`;
}

function connectedMembersSection(c, groupNo) {
  if (!c.members.length) return '';
  return `<div class="card wide"><h2>Closest connections</h2>
    <p class="muted small">Each member's strongest connections. Click a member to see them.</p>
    <div class="table-wrap"><table><thead><tr><th>Member</th><th class="num">Score</th><th class="num">Connections</th><th>Group</th></tr></thead><tbody>${c.members
      .map((m) => `<tr><td><details><summary>${esc(m.username)}</summary>
          <div class="small" style="margin-top:4px">${m.top.map((t) => `${esc(t.username)} <span class="muted">${num(t.score)}</span>`).join(' · ') || '<span class="muted">—</span>'}</div></details></td>
        <td class="num">${num(m.score)}</td><td class="num">${num(m.connections)}</td><td>${m.groupId && groupNo.has(m.groupId) ? `Group ${groupNo.get(m.groupId)}` : '—'}</td></tr>`)
      .join('')}</tbody></table></div></div>`;
}

/** Groups, pairs and members for one server's connections, or the part of them a search matched. */
function connectionsGrid(c, empty) {
  // A search result carries each group's number from the server's full list.
  const groupNo = c.groupNumbers ? new Map(Object.entries(c.groupNumbers)) : new Map(c.groups.map((g, i) => [g.id, i + 1]));
  return `<div class="grid">${groupsSection(c, empty, groupNo)}${pairsSection(c, empty)}${connectedMembersSection(c, groupNo)}</div>`;
}

/** A search box that puts the search in the page's address as ?q=, so it survives refreshes. */
function searchForm(base, q, placeholder) {
  return `<form class="row" id="connsearch" style="margin-bottom:12px" data-base="${esc(base)}">
    <input type="search" name="q" placeholder="${esc(placeholder)}" value="${esc(q)}" style="flex:1;min-width:200px">
    <button class="primary">Search</button>${q ? `<a class="button" href="${esc(base)}">Clear</a>` : ''}</form>`;
}

function wireSearchForm(main) {
  main.querySelector('#connsearch')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = e.target.elements.q.value.trim();
    location.hash = `${e.target.dataset.base}${value ? `?q=${encodeURIComponent(value)}` : ''}`;
  });
}

export async function connections(main, { guildId, query }) {
  const q = query.get('q') ?? '';
  main.innerHTML = loading;
  // A search only ever looks at this server; the worker checks the viewer may see it.
  const guild = await api(`/api/guilds/${guildId}`);
  if (guild.statsAccess === false) {
    main.innerHTML = `${notices(guild)}<div class="empty">Activity and connection data for this server isn't available here. The bot's owner can allow it.</div>`;
    return;
  }
  const found = q ? await api(`/api/guilds/${guildId}/connections?q=${encodeURIComponent(q)}`) : null;
  const c = found ?? guild.connections ?? { pairs: [], members: [], groups: [] };
  const off = trackerOff(guild, 'connectionTracking', 'Connection tracking');
  main.innerHTML = `${notices(guild)}${off && guild.connections?.pairs?.length ? `<div class="banner warn">${esc(off)} What was recorded so far is still shown.</div>` : ''}
    <p class="muted small">Scores: a reply is 3 points, a mention 2, a reaction 1, a back-and-forth chat 1, and every 10 minutes together in voice or the same game 1. Only counts are kept, never message text.</p>
    ${searchForm(`#/g/${guildId}/connections`, q, 'Find a member by name or user ID…')}
    ${q ? `<p class="muted small">Groups, pairs and connections involving "${esc(q)}" in this server.</p>` : ''}
    ${connectionsGrid(c, q ? `Nothing involving "${q}".` : off)}`;
  wireSearchForm(main);
}

// ---------------------------------------------------------------------------
//   Settings
// ---------------------------------------------------------------------------

function statRow(guild, stat) {
  const type = guild.settings.statChannels.types.find((t) => t.type === stat.type);
  return `<div class="stat-row" data-type="${esc(stat.type)}" data-channel="${esc(stat.channelId ?? '')}">
    <div class="row"><strong style="flex:1">${esc(type?.label ?? stat.type)}</strong><button type="button" class="small" data-remove>Remove</button></div>
    ${type?.role ? `<select name="roleId" aria-label="Role to count">${guild.roles.map((r) => option(r.id, `@${r.name}`, r.id === stat.roleId)).join('')}</select>` : ''}
    <input type="text" name="name" value="${esc(stat.name)}" maxlength="80" aria-label="Channel name">
    ${stat.current ? `<span class="muted small">Showing now: ${esc(stat.current)}</span>` : ''}
  </div>`;
}

function statChannelsCard(guild) {
  if (!guild.features.statChannels) return `<div class="card"><h2>Stat channels</h2><p class="muted">Turned off in the bot's .env.</p></div>`;
  const { stats, types } = guild.settings.statChannels;
  return `<form class="card" id="stat-channels">
    <h2>Stat channels</h2>
    <p class="muted small">Public counts, shown as locked voice channels in a "📊 Server Stats 📈" category. Discord lets a channel be renamed twice every 10 minutes, so a count can take up to 5 minutes to change. In a name, <code>{count}</code> is the number and <code>{role}</code> the role's name.</p>
    <div id="stat-rows">${stats.map((s) => statRow(guild, s)).join('')}</div>
    <div class="row" style="margin-bottom:14px">
      <select id="stat-type" aria-label="Stat to add">${types.map((t) => option(t.type, t.label)).join('')}</select>
      <button type="button" id="stat-add">Add</button>
    </div>
    <button class="primary" type="submit">Save</button>
  </form>`;
}

function wireStatChannels(main, guild, rerender) {
  const form = main.querySelector('#stat-channels');
  if (!form) return;
  const rows = form.querySelector('#stat-rows');
  form.querySelector('#stat-add').addEventListener('click', () => {
    const type = guild.settings.statChannels.types.find((t) => t.type === form.querySelector('#stat-type').value);
    if (type.role && !guild.roles.length) return toast('This server has no roles to count.', true);
    rows.insertAdjacentHTML('beforeend', statRow(guild, { type: type.type, name: type.name, roleId: type.role ? guild.roles[0].id : null }));
  });
  rows.addEventListener('click', (e) => e.target.closest('[data-remove]')?.closest('.stat-row').remove());
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const stats = [...rows.querySelectorAll('.stat-row')].map((row) => ({
      type: row.dataset.type,
      channelId: row.dataset.channel || null,
      roleId: row.querySelector('[name=roleId]')?.value ?? null,
      name: row.querySelector('[name=name]').value,
    }));
    act(e.submitter, guild.id, 'statchannels.set', { stats }, rerender);
  });
}

export async function serverstats(main, ctx) {
  main.innerHTML = loading;
  const guild = await api(`/api/guilds/${ctx.guildId}`);
  main.innerHTML = `${notices(guild)}${statChannelsCard(guild)}`;
  wireStatChannels(main, guild, () => serverstats(main, ctx));
}

function tempVoiceCard(guild) {
  const tv = guild.settings.tempVoice;
  const body = !guild.features.tempVoice || !tv
    ? '<p class="muted">Turned off in the bot\'s .env.</p>'
    : tv.setUp
      ? `<p>Joining <b>${esc(tv.hubName ?? 'the join channel')}</b> makes a voice channel named after the member, in <b>${esc(tv.categoryName ?? 'its category')}</b>. ${num(tv.active)} in use now.</p>
        ${tv.hubName ? '' : '<div class="banner warn">The join channel was deleted. Set it up again to bring it back.</div>'}
        <p class="muted small">Owners manage their channel with buttons in its chat: rename, user limit, lock, private (only invited members can see and join), invite, remove and transfer. Channels disappear when everyone leaves.</p>
        <div class="row"><button data-tempvoice="setup">Set up again</button><button data-tempvoice="remove">Remove</button></div>`
      : `<p class="muted">Makes a <b>Temp Voice Channels</b> category with a <b>Join To Create</b> channel. Joining it gives a member their own voice channel, which disappears when everyone leaves. Needs the bot to have Move Members.</p>
        <button class="primary" data-tempvoice="setup">Set up</button>`;
  return `<div class="card" id="temp-voice"><h2>Temporary voice channels</h2>${body}</div>`;
}

// ---------------------------------------------------------------------------
//   Server roles and the staff section (Settings, and two parts of Full Setup)
// ---------------------------------------------------------------------------

// The roles and channels the bot makes, by key. The bot can send its own role names (serverRoles.names).
const ROLE_NAMES = { highStaff: 'High Staff', moderator: 'Moderator', staff: 'Staff', bot: 'Bot', member: 'Member' };
const TEAM_KEYS = ['highStaff', 'moderator', 'staff'];
// The snapshot lists only text channels, so the category and voice channels go by the names the bot gives them
// (it reuses existing ones only when the names match).
const STAFF_CHANNELS = [['general', '#staff-general'], ['logs', '#staff-bot-logs'], ['commands', '#staff-bot-commands'], ['vc1', '🔊 Staff VC 01'], ['vc2', '🔊 Staff VC 02']];
/** "#staff-general, …, Staff VC 01 and Staff VC 02". */
const staffChannelList = () => listOf(STAFF_CHANNELS.map(([, name]) => name.replace('🔊 ', '')));

/** Whether the worker takes this kind of change yet. A new kind needs the worker deployed, and the worker lists what it takes in /api/me. */
const workerTakes = (me, type) => Boolean(me?.commands?.includes(type));
const notYet = (command) => `<p class="muted small">Not available here yet: the control panel's server needs an update first. <code>${command}</code> in Discord works now.</p>`;

const roleNames = (guild) => ({ ...ROLE_NAMES, ...guild.settings.serverRoles?.names });
const roleById = (guild, id) => (id ? guild.roles.find((r) => r.id === id) : null);

/** The roles that see the staff section by default: High Staff, Moderator and Staff from the roles setup. */
const teamRoleIds = (guild) => TEAM_KEYS.map((key) => guild.settings.serverRoles?.roles?.[`${key}RoleId`]).filter(Boolean);

function autoAssignField(guild, checked) {
  const sr = guild.settings.serverRoles;
  const names = roleNames(guild);
  return sr.canAutoAssign
    ? `<label class="switch top"><input type="checkbox" name="autoAssign"${checked ? ' checked' : ''}> <span>Give new members @${esc(names.member)}, and bots @${esc(names.bot)}, when they join. Everyone already here gets theirs too, in the background.</span></label>`
    : `<p class="muted small">Giving roles to people as they join needs the Server Members intent, which this bot doesn't have, so the roles are only made.</p>`;
}

/** Options for "who sees the staff section": the team from the roles setup, or one role. */
function staffSeenByOptions(guild, selected) {
  const team = teamRoleIds(guild).map((id) => roleById(guild, id)).filter(Boolean);
  const names = roleNames(guild);
  const fallback = team.length ? listOf(team.map((r) => `@${r.name}`)) : `${listOf(TEAM_KEYS.map((key) => `@${names[key]}`))} from Server roles`;
  return option('', fallback, !selected) + guild.roles.map((r) => option(r.id, `Only @${r.name}`, r.id === selected)).join('');
}

function serverRolesCard(guild, me) {
  const sr = guild.settings.serverRoles;
  if (!sr) return '';
  const names = roleNames(guild);
  const r = sr.roles;
  const ready = workerTakes(me, 'roles.setup');
  const keys = Object.keys(sr.permissions ?? ROLE_NAMES);
  const rows = keys.map((key) => {
    const id = r?.[`${key}RoleId`];
    const role = roleById(guild, id);
    const name = role ? `@${esc(role.name)}` : `@${esc(names[key] ?? key)}${r ? ' <span class="muted">(deleted; set up again to remake it)</span>' : ''}`;
    const perms = sr.permissions?.[key] ?? [];
    return `<tr><td>${name}</td><td class="small">${perms.length ? esc(perms.join(', ')) : '<span class="muted">none</span>'}</td></tr>`;
  });
  return `<form class="card" id="serverroles">
      <h2>Server roles</h2>
      <p class="muted small">${r
        ? 'Set up. Running it again remakes any of these roles that was deleted; the others are kept as they are.'
        : `Makes ${esc(listOf(keys.map((key) => `@${names[key] ?? key}`)))}. A role with the same name that's already here is used instead, and roles already here are never changed.`}</p>
      <div class="table-wrap"><table><thead><tr><th>Role</th><th>Permissions it's made with</th></tr></thead><tbody>${rows.join('')}</tbody></table></div>
      <p class="muted small">A new role only gets the permissions that both you and the bot have, so nobody can make a role stronger than they are; the reply says which were left out. @${esc(names.highStaff)}, @${esc(names.moderator)} and @${esc(names.staff)} go just below your highest role (for the server's owner, just below the lowest admin role).</p>
      <div style="margin-top:14px">${autoAssignField(guild, r ? r.autoAssign : true)}</div>
      ${ready ? '' : notYet('/setup roles')}
      <button class="primary" type="submit"${ready ? '' : ' disabled'}>${r ? 'Save' : 'Set up roles'}</button>
    </form>`;
}

function staffSectionCard(guild, me) {
  const sr = guild.settings.serverRoles;
  if (!sr) return '';
  const s = sr.staffSection;
  const ready = workerTakes(me, 'staff.setup');
  // A section seen by one role that isn't simply the whole team was made for that role.
  const team = teamRoleIds(guild);
  const only = s?.roleIds?.length === 1 && !(team.length === 1 && team[0] === s.roleIds[0]) ? s.roleIds[0] : '';
  const channelLabel = ([key, name]) => {
    const id = s.channelIds?.[key];
    if (!id) return `<span class="muted">${esc(name)} (deleted)</span>`;
    const text = guild.channels.find((c) => c.id === id);
    return esc(text ? `#${text.name}` : name);
  };
  const seenBy = (s?.roleIds ?? []).map((id) => roleById(guild, id)).filter(Boolean).map((role) => `@${role.name}`);
  return `<form class="card" id="staffsection">
      <h2>Staff section</h2>
      ${s
        ? `<p class="small">${s.categoryId ? 'The <b>Staff</b> category' : '<span class="muted">The Staff category (deleted)</span>'}: ${listOf(STAFF_CHANNELS.map(channelLabel))}.
            Seen only by ${esc(listOf([...(seenBy.length ? seenBy : ['admins']), 'the bot']))}.${s.channelIds?.logs && s.channelIds.logs === guild.settings.logChannelId ? ' Bot logs go to #staff-bot-logs.' : ''}</p>
          <p class="muted small">Setting it up again remakes anything that was deleted. Changing who sees a section that's already here needs Manage Channels and Manage Roles.</p>`
        : `<p class="muted small">Makes a <b>Staff</b> category with ${esc(staffChannelList())}, seen only by your staff and the bot. Channels with those names in a Staff category are used instead. If the server has no log channel, #staff-bot-logs becomes it.</p>`}
      <label class="field"><span>Seen by</span><select name="staffRoleId">${staffSeenByOptions(guild, only)}</select></label>
      ${ready ? '' : notYet('/setup staff')}
      <button class="primary" type="submit"${ready ? '' : ' disabled'}>${s ? 'Save' : 'Set up the staff section'}</button>
    </form>`;
}

// ---------------------------------------------------------------------------
//   Community channels (Settings, and a part of Full Setup)
// ---------------------------------------------------------------------------

// Which group each channel goes in. The bot gives the names (community.names); these are the fallback.
const COMMUNITY_GROUPS = [
  ['Information', 'read-only for members', [['welcome', '#welcome'], ['rules', '#rules'], ['announcements', '#announcements'], ['faq', '#faq']]],
  ['Community', '', [['general', '#general'], ['introductions', '#introductions'], ['media', '#media'], ['offTopic', '#off-topic'], ['suggestions', '#suggestions'], ['botCommands', '#bot-commands']]],
  ['Voice', '', [['generalVoice', 'General'], ['afk', 'AFK']]],
  ['Staff only', 'in the staff section if there is one', [['updates', '#community-updates']]],
];
// What Discord checks before a server can turn Community on.
const COMMUNITY_CHECKS = [
  ['verification', 'Verified email required'], ['contentFilter', 'Media scanned for all members'], ['notifications', 'Notifications mentions only'],
  ['everyone', 'No moderation permissions on @everyone'], ['rulesChannel', 'Rules channel'], ['updatesChannel', 'Community updates channel'],
];
const COMMUNITY_OWNER_STEP = "Turning Community on is the server owner's step: <b>Server Settings → Enable Community</b> (it means accepting Discord's Community Guidelines).";

/** One group's channels: the name the channel has now (text channels), else the bot's name for it; deleted ones marked. */
function communityGroup(guild, c, [title, about, keys]) {
  const label = ([key, fallback]) => {
    const name = c.names?.[key] ?? fallback;
    if (!c.community) return esc(name);
    const id = c.community.channelIds?.[key];
    if (!id) return `<span class="muted">${esc(name)} (deleted)</span>`;
    const text = guild.channels.find((ch) => ch.id === id);
    return esc(text ? `#${text.name}` : name);
  };
  return `<li><b>${esc(title)}</b>${about ? ` <span class="muted">(${esc(about)})</span>` : ''}: ${listOf(keys.map(label))}</li>`;
}

/** The starter rules switch: only when there's no rules channel yet, since rules are only posted in a new one. */
const rulesMessageField = (c) => (c.checklist?.rulesChannel ? '' : `<label class="switch"><input type="checkbox" name="rulesMessage" checked> Post starter rules in a new ${esc(c.names?.rules ?? '#rules')}</label>`);

function communityCard(guild, me) {
  const c = guild.settings.community;
  if (!c) return '';
  const ready = workerTakes(me, 'community.setup');
  const checks = COMMUNITY_CHECKS.map(([key, label]) => `<li>${c.checklist?.[key] ? '✅' : '⬜'} ${esc(label)}</li>`).join('');
  return `<form class="card" id="community">
      <h2>Community channels</h2>
      <p class="muted small">${c.community
        ? 'Set up. Running it again remakes anything that was deleted, and makes the server\'s settings strict enough for Community again if they were loosened.'
        : 'Makes these categories and channels. Channels already here, by name or set in the server\'s settings, are used instead, never made twice; using one needs Manage Channels and Manage Permissions in it.'}</p>
      <ul class="small">${COMMUNITY_GROUPS.map((group) => communityGroup(guild, c, group)).join('')}</ul>
      <p class="muted small">It only makes the server's settings stricter: verification Low, media scanned for all members, notifications mentions only, moderation permissions off @everyone (that needs Manage Roles), and AFK as the AFK channel. Not during a raid or lockdown. Full Reset keeps all of it.</p>
      <h3>Discord's Community checklist</h3>
      <ul class="small plain">${checks}</ul>
      ${c.communityOn ? '<p class="small">✅ Community is on.</p>' : `<p class="small">${COMMUNITY_OWNER_STEP}</p>`}
      ${rulesMessageField(c)}
      ${ready ? '' : notYet('/setup community')}
      <button class="primary" type="submit"${ready ? '' : ' disabled'}>${c.community ? 'Update' : 'Set up community channels'}</button>
    </form>`;
}

// Form pieces shared by Settings and the Setup tab's Full Setup. Field names are unique within each form.

/**
 * The ticket form. With a bot that has server roles, tickets have two roles: one handles open tickets, the
 * other sees closed ones (the archive). In Full Setup (`full`), the empty choices mean the roles setup's
 * Moderator and High Staff when there are any, and the archive's 'none' means admins only.
 */
function ticketFields(guild, t, full = false) {
  const types = t?.types?.length ? t.types : ['Report A Problem'];
  const twoRoles = Boolean(guild.settings.serverRoles);
  const names = roleNames(guild);
  const roleOptions = (selected) => guild.roles.map((r) => option(r.id, `@${r.name}`, r.id === selected)).join('');
  // A server set up before archive roles has no archiveRoleId at all: its archive follows the handling role.
  const archiveSaved = Boolean(t) && Object.hasOwn(t, 'archiveRoleId');
  // Settings: '=' keeps an archive that follows the handling role, and '' is admins only. Full Setup: '' is High
  // Staff if there is one (else the archive isn't set, so it follows the handling role), and 'none' is admins only.
  const archiveOptions = full
    ? option('', `@${names.highStaff} from Roles, else the handling role`, !archiveSaved) + option('none', 'None: admins only', archiveSaved && !t.archiveRoleId)
    : (t && !archiveSaved ? option('=', 'Same as the handling role', true) : '') + option('', 'None: admins only', archiveSaved && !t.archiveRoleId || !t);
  const roles = twoRoles
    ? `<label class="field"><span>Handles tickets</span><select name="staffRoleId">${option('', full ? `@${names.moderator} from Roles, else admins only` : 'None: admins only', !t?.staffRoleId)}${roleOptions(t?.staffRoleId)}</select>
        <span class="muted small">Sees, claims and closes open tickets.</span></label>
      <label class="field"><span>Sees closed tickets (archive)</span><select name="archiveRoleId">
        ${archiveOptions}${roleOptions(archiveSaved ? t.archiveRoleId : null)}</select>
        <span class="muted small">Reads closed tickets and can send anyone's transcript, and sees open tickets too. Anyone with Manage Server always can.</span></label>`
    : `<label class="field"><span>Staff role</span><select name="staffRoleId">${option('', 'None: admins only', !t?.staffRoleId)}${roleOptions(t?.staffRoleId)}</select></label>`;
  return `<label class="field"><span>Ticket types</span><textarea name="types" rows="4" spellcheck="false">${esc(types.join('\n'))}</textarea>
      <span class="muted small">One per line, up to 25. Members pick one from the dropdown when they open a ticket.</span></label>
    ${roles}
    <label class="field"><span>Queue channel</span><select name="queueChannelId">${channelOptions(guild, t?.queueChannelId, 'None: claim inside each ticket')}</select>
      <span class="muted small">Lists new tickets with their details, so pick a channel only staff can see.</span></label>
    <label class="switch"><input type="checkbox" name="pingStaff"${t?.pingStaff ? ' checked' : ''}> Ping the ${twoRoles ? 'handling' : 'staff'} role for new tickets</label>`;
}

/** The ticket form's values. "Same as the handling role" leaves the archive role out, which keeps what the server has; Full Setup's 'none' goes as it is. */
const readTicketFields = (f) => ({
  types: f.types.value.split('\n').map((line) => line.trim()).filter(Boolean),
  staffRoleId: f.staffRoleId.value || null,
  queueChannelId: f.queueChannelId.value || null,
  pingStaff: f.pingStaff.checked,
  ...(f.archiveRoleId && f.archiveRoleId.value !== '=' ? { archiveRoleId: f.archiveRoleId.value || null } : {}),
});

const XP_FIELDS = [
  ['messageMin', 'Least XP per message', 1000],
  ['messageMax', 'Most XP per message', 1000],
  ['cooldownSeconds', 'Seconds between messages that earn XP', 3600],
  ['voicePerMinute', 'XP per minute in voice with others', 1000],
];

function levelFields(guild, lc) {
  const channels = guild.channels.map((c) => option(c.id, `#${c.name}`, c.id === lc.announce)).join('');
  return `<label class="field"><span>Level-up messages</span><select name="announce">
        ${option('here', 'Where they levelled up', lc.announce === 'here')}${option('off', 'Off', lc.announce === 'off')}<optgroup label="In one channel">${channels}</optgroup></select></label>
    <label class="field"><span>Level-up message</span><textarea name="message" rows="2" maxlength="1000" placeholder="${esc(lc.defaultMessage)}">${esc(lc.message ?? '')}</textarea>
      <span class="muted small">Blank uses the default. <code>{user}</code> mentions them, <code>{name}</code> is their name, <code>{level}</code> the new level, <code>{server}</code> the server, <code>{roles}</code> any reward roles.</span></label>
    <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px">${XP_FIELDS.map(([key, label, max]) =>
      `<label class="field" style="margin:0"><span>${label}</span><input type="number" name="${key}" min="0" max="${max}" step="1" value="${esc(lc.xp[key])}" placeholder="${esc(lc.xpDefaults[key])}"></label>`).join('')}</div>`;
}

const readLevelFields = (f) => ({
  announce: f.announce.value,
  message: f.message.value,
  xp: Object.fromEntries(XP_FIELDS.map(([key]) => [key, Number(f[key].value)])),
});

function levelsCard(guild) {
  if (!guild.features.levels) return '<div class="card"><h2>Levels</h2><p class="muted">Turned off in the bot\'s .env.</p></div>';
  const lc = guild.settings.levelConfig;
  const rewards = Object.entries(lc.rewards ?? {}).sort((a, b) => a[0] - b[0]);
  const role = (id) => guild.roles.find((r) => r.id === id);
  return `<form class="card" id="levels">
      <h2>Levels</h2>
      <p class="muted small">Members earn XP from messages and time in voice with others. Turn levels on or off under General.</p>
      ${levelFields(guild, lc)}
      <p class="small" style="margin:14px 0"><b>Reward roles:</b> ${rewards.length ? rewards.map(([level, id]) => `level ${esc(level)} → ${esc(role(id) ? `@${role(id).name}` : 'a deleted role')}`).join(' · ') : 'none'}.
        <span class="muted">Add or remove them with <code>/levels reward</code> in Discord, which also gives the role to members already past that level.</span></p>
      ${claimFields(guild)}
      <button class="primary" type="submit">Save</button>
    </form>`;
}

// How XP brought over from elsewhere (a spreadsheet import or a member's /claim-level) is combined with
// what a member has here. The bot sends these labels; these are for a snapshot from before it did.
const MERGE_LABELS = { replace: 'Replace what they have', higher: 'Keep the higher of the two', add: 'Add them together' };
const BASIS_LABELS = { level: 'Keep their level', xp: 'Keep their total XP' };

/** "A", "A and B", "A, B and C". */
const listOf = (names) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);

/** Members bringing their level over from another bot with /claim-level (part of the Levels form). */
function claimFields(guild) {
  const lc = guild.settings.levelConfig;
  if (!lc.claim) return '';
  const modes = guild.settings.levelImport?.modes ?? MERGE_LABELS;
  const sources = lc.claimSources ?? [];
  const ready = sources.filter((s) => s.ready).map((s) => s.name);
  const missing = sources.filter((s) => !s.ready).map((s) => s.name);
  return `<h3>Levels from other bots</h3>
    <label class="switch top"><input type="checkbox" name="claimOn"${lc.claim.enabled ? ' checked' : ''}> <span>Let members bring their level over from another bot (<code>/claim-level</code>, once each)</span></label>
    <label class="field"><span>A claimed level</span><select name="claimMode">${Object.entries(modes).map(([key, label]) => option(key, label, key === lc.claim.mode)).join('')}</select></label>
    <p class="muted small">${ready.length ? `Members can claim from ${esc(listOf(ready))}.` : 'No other bot can be claimed from yet.'}${missing.length
      ? ` ${esc(listOf(missing))} ${missing.length === 1 ? "isn't" : "aren't"} available: the bot's operator hasn't added the API key ${missing.length === 1 ? 'it needs' : 'they need'}.`
      : ''}</p>`;
}

const readClaimFields = (f) => (f.claimOn ? { claim: { enabled: f.claimOn.checked, mode: f.claimMode.value } } : {});

// The worker takes a level import of up to this many bytes: the payload as JSON, in UTF-8, measured the same
// way as LARGE_PAYLOADS in worker/src/index.js. Enough for 50,000 rows of id, XP and level.
const MAX_IMPORT_BYTES = 1_800_000;
const megabytes = (bytes) => `${(bytes / 1_000_000).toFixed(bytes < 10_000_000 ? 2 : 1)} MB`;
// Which basis was picked for each server's preview: a file with only XP, or only levels, makes the bot use the other.
const pickedBasis = new Map();

function importPreview(guild, li, modes, bases) {
  const p = li.preview;
  const rewards = Object.keys(guild.settings.levelConfig.rewards ?? {}).length > 0;
  const picked = pickedBasis.get(guild.id);
  const skipped = [
    [p.unchanged, 'unchanged'],
    [p.optedOut, 'opted out (skipped)'],
    [p.notInServer, 'not in the server (skipped)'],
    [p.bots, 'bots (skipped)'],
    [p.invalid, "rows the bot couldn't read"],
    [p.duplicates, 'listed more than once (the last row counts)'],
  ].filter(([n]) => n);
  return `<div class="import-preview">
      <h3>Preview</h3>
      <p class="small">By ${esc(p.by)} ${esc(ago(p.at))}: ${esc(modes[p.mode]?.toLowerCase() ?? p.mode)}, ${esc(bases[p.basis]?.toLowerCase() ?? p.basis)}. Nothing has changed yet, and the preview expires ${esc(ago(p.expiresAt))}.</p>
      ${picked && picked !== p.basis ? `<p class="small">The file has only ${p.basis === 'xp' ? 'XP, so their total XP is kept' : 'levels, so their level is kept'}.</p>` : ''}
      ${p.membersChecked === false ? `<div class="banner warn">The bot couldn't list this server's members, so no one was skipped as not in the server.</div>` : ''}
      <p><b>${num(p.changes)}</b> of the <b>${num(p.rows)}</b> members in the file would change.</p>
      ${skipped.length ? `<p class="muted small">${skipped.map(([n, label]) => `${num(n)} ${label}`).join(' · ')}</p>` : ''}
      ${p.top?.length
        ? `<p class="muted small" style="margin-bottom:4px">Highest after the import:</p>
          <div class="table-wrap"><table><thead><tr><th>Member</th><th class="num">Level</th><th class="num">XP</th></tr></thead><tbody>${p.top
            .map((m) => `<tr><td>${esc(m.username)}</td><td class="num">${num(m.levelBefore)} → ${num(m.levelAfter)}</td><td class="num">${num(m.before)} → ${num(m.after)}</td></tr>`)
            .join('')}</tbody></table></div>`
        : ''}
      ${rewards ? `<label class="switch" style="margin:12px 0 0"><input type="checkbox" id="giveroles"> Give reward roles for the new levels</label>` : ''}
      <div class="row" style="margin-top:12px"><button class="primary" data-import="apply"${p.changes ? '' : ' disabled'}>Apply import</button><button data-import="cancel">Cancel</button></div>
      <p class="muted small">Applying works it out again against everyone's XP at that moment.${rewards ? ' Reward roles are given in the background and stay even if the import is undone.' : ''}</p>
    </div>`;
}

/** Levels from another bot's spreadsheet export: preview, then apply or cancel; the latest import can be undone. */
function levelImportCard(guild) {
  const li = guild.settings.levelImport;
  if (!guild.features.levels || !li) return '';
  const modes = li.modes ?? MERGE_LABELS;
  const bases = li.bases ?? BASIS_LABELS;
  const p = li.preview;
  const basis = (p && pickedBasis.get(guild.id)) || p?.basis || 'level';
  const last = li.last;
  return `<div class="card" id="levelimport">
      <h2>Import levels</h2>
      <p class="muted small">Bring members' levels over from another bot's spreadsheet export. You see a preview first; nothing changes until you apply it.</p>
      <form id="importform">
        <label class="field"><span>Spreadsheet (CSV)</span><input type="file" name="file" accept=".csv,.tsv,.txt,text/csv,text/plain">
          <span class="muted small">Separated by commas, semicolons or tabs, up to 50,000 rows. With a header row the columns can be in any order: <code>id</code> (or <code>user_id</code>), <code>xp</code> (or <code>exp</code>, <code>score</code>, <code>points</code>) and <code>level</code>. Without one, each row is the user ID, then XP, then optionally the level. Opted-out members, bots and people who aren't in the server are skipped.</span></label>
        <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px">
          <label class="field" style="margin:0"><span>From the file</span><select name="basis">${Object.entries(bases).map(([key, label]) => option(key, label, key === basis)).join('')}</select></label>
          <label class="field" style="margin:0"><span>Combined with their level here</span><select name="mode">${Object.entries(modes).map(([key, label]) => option(key, label, key === (p?.mode ?? 'higher'))).join('')}</select></label>
        </div>
        <div class="row" style="margin-top:14px"><button class="primary" type="submit">Preview</button>${p ? '<span class="muted small">Previewing another file replaces the preview below.</span>' : ''}</div>
      </form>
      ${p ? importPreview(guild, li, modes, bases) : ''}
      ${last
        ? `<div class="import-last">
            <h3>Last import</h3>
            <p class="small">${esc(dateTime(last.at))} by ${esc(last.by)}: ${num(last.count)} member${last.count === 1 ? '' : 's'} (${esc(modes[last.mode]?.toLowerCase() ?? last.mode)}, ${esc(bases[last.basis]?.toLowerCase() ?? last.basis)}).</p>
            <button class="danger" data-import="undo">Undo last import</button>
            <p class="muted small">Each member loses only what the import gave them and keeps any XP earned since. Reward roles already given stay.</p>
          </div>`
        : ''}
    </div>`;
}

function wireLevelImport(main, guild, rerender) {
  const card = main.querySelector('#levelimport');
  if (!card) return;
  card.querySelector('#importform').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const file = f.file.files[0];
    if (!file) return toast('Choose the spreadsheet (CSV) file first.', true);
    // The bot skips blank lines and spaces around each line, so they're left out to keep the upload small.
    const text = (await file.text()).split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join('\n');
    if (!text) return toast('That file is empty.', true);
    const payload = { text, basis: f.basis.value, mode: f.mode.value };
    // Bytes, as the worker counts them: names in other alphabets or with emoji take two to four bytes a letter.
    const size = new TextEncoder().encode(JSON.stringify(payload)).length;
    if (size > MAX_IMPORT_BYTES) {
      return toast(`That file is too large to send in one go (${megabytes(size)}; the most is ${megabytes(MAX_IMPORT_BYTES)}). Split it into smaller files and import them one at a time.`, true);
    }
    pickedBasis.set(guild.id, payload.basis);
    act(e.submitter, guild.id, 'levelimport.preview', payload, rerender);
  });
  card.addEventListener('click', (e) => {
    const button = e.target.closest('[data-import]');
    if (!button) return;
    const what = button.dataset.import;
    const last = guild.settings.levelImport.last;
    if (what === 'undo' && !confirm(`Undo the import from ${dateTime(last.at)}? ${num(last.count)} member${last.count === 1 ? '' : 's'} lose what it gave them and keep any XP earned since. Reward roles already given stay.`)) return;
    act(button, guild.id, `levelimport.${what}`, what === 'apply' ? { giveRoles: Boolean(card.querySelector('#giveroles')?.checked) } : {}, rerender);
  });
}

export async function settings(main, ctx) {
  const { guildId } = ctx;
  main.innerHTML = loading;
  const guild = await api(`/api/guilds/${guildId}`);
  const s = guild.settings;
  const t = s.tickets;
  const offNote = (feature) => (guild.features[feature] ? '' : ` <span class="muted small">(disabled in the bot's .env, so this has no effect)</span>`);
  // Statistics are switched off by emailed request (Privacy Policy, section 7), so only the owner can change them.
  const owner = ctx.me.user.isOwner;
  const tracker = (key, label) =>
    `<label class="switch"><input type="checkbox" name="${key}"${s[key] ? ' checked' : ''}${owner ? '' : ' disabled'}> ${label}${offNote(key)}</label>`;

  main.innerHTML = `${notices(guild)}
    <div class="grid">
      <form class="card" id="general">
        <h2>General</h2>
        <label class="field"><span>Log channel</span>
          <select name="logChannelId">${channelOptions(guild, s.logChannelId)}</select>
          <span class="muted small">Moderation, bot actions and server events are posted here. The panel's log history works either way.</span></label>
        <label class="switch"><input type="checkbox" name="wordFilter"${s.wordFilter ? ' checked' : ''}> Word filter${offNote('wordFilter')}</label>
        <label class="switch"><input type="checkbox" name="updateNotes"${s.updateNotes !== false ? ' checked' : ''}> Bot update notes <span class="muted small">(new features, posted in the log channel)</span></label>
        <label class="switch"><input type="checkbox" name="levels"${s.levels !== false ? ' checked' : ''}> Levels <span class="muted small">(XP and levels from activity)</span>${offNote('levels')}</label>
        <h3>Statistics</h3>
        ${tracker('gameTracking', 'Game tracking')}${tracker('voiceTracking', 'Voice tracking')}${tracker('activityTracking', 'Activity tracking')}${tracker('connectionTracking', 'Connection tracking')}
        ${owner ? '' : `<p class="muted small" style="margin:0 0 10px">To turn statistics off for this server, email the bot's operator (Privacy Policy, section 7).</p>`}
        <button class="primary" type="submit">Save</button>
      </form>
      ${serverRolesCard(guild, ctx.me)}
      ${staffSectionCard(guild, ctx.me)}
      ${communityCard(guild, ctx.me)}
      <form class="card" id="tickets">
        <h2>Tickets</h2>
        <p class="muted small">${t
          ? `Members open tickets from the dropdown in ${esc(channelName(guild, t.channelId))}. Each ticket gets its own private channel.`
          : 'Makes a <b>Support Tickets</b> category with a <b>Create A Ticket</b> channel, where members pick a ticket type from a dropdown. Each ticket gets its own private channel.'}</p>
        ${ticketFields(guild, t)}
        <button class="primary" type="submit">${t ? 'Save' : 'Create the ticket section'}</button>
      </form>
      ${levelsCard(guild)}
      ${levelImportCard(guild)}
      ${tempVoiceCard(guild)}
    </div>`;

  main.querySelector('#temp-voice')?.addEventListener('click', (e) => {
    const button = e.target.closest('[data-tempvoice]');
    if (!button) return;
    if (button.dataset.tempvoice === 'remove' && !confirm('Remove the join channel? Channels in use disappear when they empty.')) return;
    act(button, guildId, `tempvoice.${button.dataset.tempvoice}`, {}, () => settings(main, ctx));
  });

  main.querySelector('#general').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const payload = {};
    if ((f.logChannelId.value || null) !== s.logChannelId) payload.logChannelId = f.logChannelId.value || null;
    for (const key of ['wordFilter', 'updateNotes', 'levels', 'gameTracking', 'voiceTracking', 'activityTracking', 'connectionTracking']) {
      if (!f[key].disabled && f[key].checked !== (s[key] !== false)) payload[key] = f[key].checked;
    }
    if (!Object.keys(payload).length) return toast('Nothing changed.');
    act(e.submitter, guildId, 'settings.update', payload, () => settings(main, ctx));
  });

  main.querySelector('#serverroles')?.addEventListener('submit', (e) => {
    e.preventDefault();
    act(e.submitter, guildId, 'roles.setup', { autoAssign: Boolean(e.target.elements.autoAssign?.checked) }, () => settings(main, ctx));
  });

  main.querySelector('#staffsection')?.addEventListener('submit', (e) => {
    e.preventDefault();
    act(e.submitter, guildId, 'staff.setup', { staffRoleId: e.target.elements.staffRoleId.value || null }, () => settings(main, ctx));
  });
  main.querySelector('#community')?.addEventListener('submit', (e) => {
    e.preventDefault();
    act(e.submitter, guildId, 'community.setup', { rulesMessage: Boolean(e.target.elements.rulesMessage?.checked) }, () => settings(main, ctx));
  });

  main.querySelector('#tickets').addEventListener('submit', (e) => {
    e.preventDefault();
    const payload = readTicketFields(e.target.elements);
    const saved = t && {
      types: t.types?.length ? t.types : ['Report A Problem'],
      staffRoleId: t.staffRoleId ?? null,
      queueChannelId: t.queueChannelId ?? null,
      pingStaff: Boolean(t.pingStaff),
      // An archive that follows the handling role differs from every choice but "Same as the handling role" (left out).
      ...('archiveRoleId' in payload ? { archiveRoleId: Object.hasOwn(t, 'archiveRoleId') ? t.archiveRoleId ?? null : '=' } : {}),
    };
    if (saved && JSON.stringify(saved) === JSON.stringify(payload)) return toast('Nothing changed.');
    act(e.submitter, guildId, 'tickets.setup', payload, () => settings(main, ctx));
  });

  main.querySelector('#levels')?.addEventListener('submit', (e) => {
    e.preventDefault();
    act(e.submitter, guildId, 'levels.update', { ...readLevelFields(e.target.elements), ...readClaimFields(e.target.elements) }, () => settings(main, ctx));
  });

  wireLevelImport(main, guild, () => settings(main, ctx));
}

// ---------------------------------------------------------------------------
//   Setup: Full Setup (once per server, like /setup full) and the Danger Zone
// ---------------------------------------------------------------------------

/** `locked`: raid protection is on and this person isn't the owner, and a Full Reset switches protection off. */
function dangerZone(guild, locked) {
  const open = (guild.tickets?.counts?.pending ?? 0) + (guild.tickets?.counts?.active ?? 0);
  return `<div class="card danger-zone" id="danger">
    <h2>Danger Zone</h2>
    <p><b>Full Reset</b> undoes the full setup so it can be run again, here or with <code>/setup full</code>:</p>
    <ul class="small">
      <li>Deletes the server stats channels and their category.</li>
      <li>Deletes the temporary voice join channel. Channels in use disappear when they empty.</li>
      <li>Deletes the "Create A Ticket" channel and clears the ticket settings${open ? `. <b>Skipped while tickets are open (${num(open)} now)</b>` : ''}. Ticket channels and the archive are kept.</li>
      ${guild.settings.serverRoles?.roles ? `<li>Keeps the server roles and everyone who has them${guild.settings.serverRoles.roles.autoAssign ? '. New members stop getting them automatically' : ''}.</li>` : ''}
      ${guild.settings.serverRoles?.staffSection ? '<li>Keeps the staff section and its history.</li>' : ''}
      ${guild.settings.community?.community ? "<li>Keeps the community channels and their history. The server's settings stay as they are.</li>" : ''}
      <li>Turns the log channel off. The channel and its messages are kept.</li>
      <li>Puts the level settings, reward roles and word filter back to their defaults. Everyone keeps their XP.</li>
      <li>Turns every raid protection off and ends any lockdown. Backups are kept.</li>
      <li>Unlocks full setup.</li>
    </ul>
    ${locked ? `<p class="small">🔒 Raid protection is on, so only the server's owner can run a Full Reset: it switches protection off. ${OWNER_ONLY_WHY}</p>` : ''}
    <label class="field"><span>Type <b>${esc(guild.name)}</b> to confirm</span><input type="text" id="resetconfirm" autocomplete="off" spellcheck="false"${locked ? ' disabled' : ''}></label>
    <button class="danger" id="fullreset" disabled>Full Reset</button>
  </div>`;
}

function wireDangerZone(main, guild, rerender) {
  const input = main.querySelector('#resetconfirm');
  const button = main.querySelector('#fullreset');
  input.addEventListener('input', () => {
    input.dataset.dirty = '1';
    button.disabled = input.disabled || input.value !== guild.name;
  });
  button.addEventListener('click', () => {
    if (!confirm(`Full Reset ${guild.name}? This deletes the channels listed and can't be undone.`)) return;
    act(button, guild.id, 'setup.reset', { confirm: input.value }, rerender);
  });
}

function fullSetupForm(guild) {
  const s = guild.settings;
  const f = guild.features;
  const off = (on) => (on ? '' : ' disabled');
  const offNote = (on) => (on ? '' : ' <span class="muted small">(off in the bot\'s .env)</span>');
  const statTypes = s.statChannels.types.filter((t) => !t.role);
  const sr = s.serverRoles;
  const names = roleNames(guild);
  // Roles and the staff section run first, so tickets and the log channel can use them.
  const roleParts = sr
    ? `<div class="card"><h2>Roles</h2>
        <label class="switch"><input type="checkbox" name="rolesOn" checked> Set up ${esc(listOf(Object.keys(sr.permissions ?? ROLE_NAMES).map((key) => `@${names[key] ?? key}`)))}</label>
        ${autoAssignField(guild, true)}
        <p class="muted small">Roles with these names that are already here are used, and never changed. A new one only gets the permissions you have yourself; Server roles in Settings shows what each can do.</p>
      </div>
      <div class="card"><h2>Staff section</h2>
        <label class="switch"><input type="checkbox" name="staffOn" checked> Make a staff-only Staff category</label>
        <p class="muted small">With ${esc(staffChannelList())}. Channels with those names in a Staff category are used instead.</p>
        <label class="field"><span>Seen by</span><select name="staffSectionRoleId">${staffSeenByOptions(guild, '')}</select></label>
      </div>`
    : '';
  // After the staff section, so #community-updates goes in it.
  const c = s.community;
  const communityPart = c
    ? `<div class="card"><h2>Community channels</h2>
        <label class="switch"><input type="checkbox" name="communityOn" checked> Make the Information, Community and Voice channels</label>
        ${rulesMessageField(c)}
        <p class="muted small">With ${esc(listOf(COMMUNITY_GROUPS.flatMap(([, , keys]) => keys.map(([key, name]) => c.names?.[key] ?? name))))}; channels already here are used instead. It makes the server's settings strict enough for Discord's Community checks; turning Community on stays the server owner's step. Settings shows the checklist.</p>
      </div>`
    : '';
  return `<form id="fullsetup" class="stack">
    <p class="muted small">Choose every part of this server's setup and run it in one go. Unlike <code>/setup full</code>, which uses the defaults, this lets you pick ticket types, which stats to show and more. Full setup runs <b>once per server</b>; after that it's locked until a Full Reset in the Danger Zone, and each part can still be changed on its own.</p>
    <div class="grid">
      ${roleParts}
      ${communityPart}
      <div class="card"><h2>Logs</h2>
        <label class="field"><span>Log channel</span><select name="logMode">
          ${option('auto', sr ? 'Keep the current one, else #staff-bot-logs from the staff section, else a new staff-only #bot-logs' : 'Make a staff-only #bot-logs (or keep the current one)', true)}${option('off', 'Off')}
          <optgroup label="Use a channel">${guild.channels.map((c) => option(`ch:${c.id}`, `#${c.name}`)).join('')}</optgroup></select></label>
        <label class="switch"><input type="checkbox" name="wordFilter"${s.wordFilter ? ' checked' : ''}${off(f.wordFilter)}> Word filter${offNote(f.wordFilter)}</label>
      </div>
      <div class="card"><h2>Tickets</h2>
        <label class="switch"><input type="checkbox" name="ticketsOn" checked> Set up tickets</label>
        ${ticketFields(guild, s.tickets, true)}
      </div>
      <div class="card"><h2>Server stats</h2>
        <label class="switch"><input type="checkbox" name="statsOn"${f.statChannels ? ' checked' : ''}${off(f.statChannels)}> Show server stats${offNote(f.statChannels)}</label>
        <p class="muted small">Locked voice channels everyone can see. Up to 10 in all; names can be changed later in the Server Stats tab.</p>
        ${statTypes.map((t) => `<label class="switch"><input type="checkbox" name="statType" value="${esc(t.type)}"${['members', 'bots'].includes(t.type) ? ' checked' : ''}${off(f.statChannels)}> ${esc(t.label)}</label>`).join('')}
        ${guild.roles.length ? `<label class="field"><span>Members with a role</span><select name="statRole" multiple size="${Math.min(6, guild.roles.length)}"${off(f.statChannels)}>${guild.roles.map((r) => option(r.id, `@${r.name}`)).join('')}</select>
          <span class="muted small">Each role picked gets its own count. Ctrl-click (⌘ on a Mac) to pick several.</span></label>` : ''}
      </div>
      <div class="card"><h2>Temporary voice</h2>
        <label class="switch"><input type="checkbox" name="tempVoice"${f.tempVoice ? ' checked' : ''}${off(f.tempVoice)}> Set up "Join To Create" voice channels${offNote(f.tempVoice)}</label>
        <p class="muted small">Joining it gives a member their own voice channel, which disappears when everyone leaves.</p>
      </div>
      <div class="card"><h2>Raid protection</h2>
        <label class="switch"><input type="checkbox" name="security"${f.security ? ' checked' : ''}${off(f.security)}> Turn on the basics${offNote(f.security)}</label>
        <p class="muted small">Join alarm, mass mention guard, link and invite filter, anti-nuke and daily backups. The rest can be switched on in the Security tab.</p>
      </div>
      <div class="card"><h2>Levels</h2>
        <label class="switch"><input type="checkbox" name="levelsOn"${s.levels !== false && f.levels ? ' checked' : ''}${off(f.levels)}> Levels on${offNote(f.levels)}</label>
        ${f.levels ? levelFields(guild, s.levelConfig) : ''}
      </div>
    </div>
    <div class="card row"><button class="primary" type="submit">Run full setup</button><span class="muted small">Takes a few seconds; the bot creates the channels one by one.</span></div>
  </form>`;
}

function readFullSetup(form, guild) {
  const f = form.elements;
  const logMode = f.logMode.value;
  const statsOn = f.statsOn.checked && !f.statsOn.disabled;
  return {
    ...(guild.settings.serverRoles
      ? {
          roles: f.rolesOn.checked ? { autoAssign: Boolean(f.autoAssign?.checked) } : false,
          staff: f.staffOn.checked ? { staffRoleId: f.staffSectionRoleId.value || null } : false,
        }
      : {}),
    ...(guild.settings.community ? { community: f.communityOn.checked ? { rulesMessage: Boolean(f.rulesMessage?.checked) } : false } : {}),
    log: logMode.startsWith('ch:') ? { mode: 'channel', channelId: logMode.slice(3) } : { mode: logMode },
    wordFilter: f.wordFilter.checked,
    tickets: f.ticketsOn.checked ? readTicketFields(f) : false,
    tempVoice: f.tempVoice.checked && !f.tempVoice.disabled,
    stats: statsOn ? { types: [...form.querySelectorAll('[name=statType]:checked')].map((i) => i.value), roleIds: [...(f.statRole?.selectedOptions ?? [])].map((o) => o.value) } : false,
    levels: guild.features.levels ? { enabled: f.levelsOn.checked, ...readLevelFields(f) } : undefined,
    security: f.security.checked && !f.security.disabled,
  };
}

export async function setup(main, ctx) {
  const { guildId } = ctx;
  main.innerHTML = loading;
  const guild = await api(`/api/guilds/${guildId}`);
  const done = guild.settings.fullSetup;
  const rerender = () => setup(main, ctx);
  main.innerHTML = `${notices(guild)}<div class="stack">
    ${done
      ? `<div class="card"><h2>Full setup</h2>
          <p>🔒 Full setup ran ${esc(dateTime(done.at))}${done.by ? ` by ${esc(done.by.username)}` : ''}, ${done.via === 'panel' ? 'from the control panel' : 'with <code>/setup full</code> in Discord'}. It's locked for this server, so it can't run again.</p>
          <p class="muted small">Each part can still be changed: Settings and Server Stats here, or the <code>/setup</code> commands in Discord. To start over, use Full Reset below.</p></div>`
      : fullSetupForm(guild)}
    ${dangerZone(guild, ownerOnly(guild, ctx.me) && protectionOn(guild))}
  </div>`;
  wireDangerZone(main, guild, rerender);
  main.querySelector('#fullsetup')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const payload = readFullSetup(e.target, guild);
    const stats = payload.stats ? payload.stats.types.length + payload.stats.roleIds.length : 0;
    if (stats > 10) return toast(`That's ${stats} stats; a server can have up to 10.`, true);
    if (!confirm('Run full setup now? It creates the channels you picked, and can only run once in this server unless you do a Full Reset.')) return;
    act(e.submitter, guildId, 'setup.full', payload, rerender);
  });
}

// ---------------------------------------------------------------------------
//   Security
// ---------------------------------------------------------------------------

const ROLE_HINT_HTML = 'Move the bot\'s role to the very top in <b>Server Settings → Roles</b> (drag it above every other role). It can only remove roles from, kick, ban or time out members whose roles are below its own, so raid protection depends on it.';
const LIMITS = [
  ['joinCount', 'Joins that start a raid'], ['joinSeconds', '…within this many seconds'], ['raidMinutes', 'Raid mode lasts (minutes)'],
  ['accountAgeDays', 'New account filter: kick accounts younger than (days)'], ['floodCount', 'Flood: messages'], ['floodSeconds', '…within this many seconds'],
  ['duplicateChannels', 'Flood: same message in this many channels'], ['mentionLimit', 'Mentions allowed in one message'],
  ['nukeCount', 'Anti-nuke: destructive actions'], ['nukeSeconds', '…within this many seconds'],
];
// Which way each limit loosens protection, as the bot judges it: 1 when a higher value is looser, -1 when a lower one is.
const LOOSER = { joinCount: 1, joinSeconds: -1, raidMinutes: -1, accountAgeDays: -1, floodCount: 1, floodSeconds: -1, duplicateChannels: 1, mentionLimit: 1, nukeCount: 1, nukeSeconds: -1 };
const CLEANUP_STRENGTH = { ask: 0, kick: 1, ban: 2 };
const OWNER_ONLY_WHY = 'Raid protection has to hold up against staff accounts that go rogue or are taken over.';
/**
 * Whether raid protection can only be tightened here: only the server's owner and the bot's owners may weaken it,
 * and the bot refuses anyone else. A worker that doesn't say who owns the server (no ownsServer) holds nothing back.
 */
const ownerOnly = (guild, me) => guild.ownsServer === false && !me?.user?.isOwner;
const protectionOn = (guild) => Object.values(guild.settings.security?.modules ?? {}).some(Boolean);

const raidKind = (k) => (k === 'joins' ? 'Join raid' : 'Nuke attempt');
const backupReason = { scheduled: 'Daily', raid: 'Raid', nuke: 'Nuke attempt', manual: 'By hand' };

function moduleSwitch(m, on, locked) {
  const held = locked && on;
  return `<label class="switch top"${held ? ' title="Only the server&#39;s owner can switch this off."' : ''}><input type="checkbox" name="module" value="${esc(m.key)}"${on ? ' checked' : ''}${held ? ' disabled' : ''}>
    <span><b>${esc(m.label)}</b>${m.fullSetup ? ' <span class="tag">full setup</span>' : ''}<br><span class="muted small">${esc(m.about)}</span></span></label>`;
}

function securityForm(guild, s, locked) {
  // For someone other than the owner: switches that are on stay on, cleanup can only get stricter, limits only
  // tighter, and no role can be added to the trusted ones.
  const cleanupOption = (value, label) => `<option value="${value}"${s.limits.cleanup === value ? ' selected' : ''}${locked && CLEANUP_STRENGTH[value] < (CLEANUP_STRENGTH[s.limits.cleanup] ?? 0) ? ' disabled' : ''}>${esc(label)}</option>`;
  const bound = (key) => {
    if (!locked || !LOOSER[key]) return ' min="1"';
    const now = Number(s.limits[key]);
    return LOOSER[key] > 0 ? ` min="1" max="${now}" data-now="${now}" data-looser="1"` : ` min="${Math.max(1, now)}" data-now="${now}" data-looser="-1"`;
  };
  const always = s.modulesInfo.filter((m) => !m.reaction);
  const reactions = s.modulesInfo.filter((m) => m.reaction);
  return `<form class="card" id="security">
    <h2>Protections</h2>
    <p class="muted small">Switch on each protection you want. <b>Watching</b> ones act all the time; <b>raid reactions</b> act only once the join alarm or anti-nuke has started raid mode.</p>
    ${locked ? `<p class="small">🔒 Only the server's owner can switch protections off, loosen the limits or the cleanup, or trust more roles or members. ${OWNER_ONLY_WHY} You can switch protections on and tighten them.</p>` : ''}
    <div class="grid">
      <div><h3>Watching</h3>${always.map((m) => moduleSwitch(m, s.modules[m.key], locked)).join('')}</div>
      <div><h3>Join gate setup</h3>
        <label class="field"><span>How to set it up</span><select name="gateMode">${option('auto', 'Set it up for me', (s.gateOptions ?? {}).mode !== 'manual')}${option('manual', "I'll choose the role and channel", (s.gateOptions ?? {}).mode === 'manual')}</select>
          <span class="muted small"><b>For me:</b> makes a Verified role and #verify, gives everyone already here the role, and hides the server from @everyone. <b>My own:</b> posts the Verify button in your channel and hands out your role; who can see what is up to you.</span></label>
        <div id="gatemanual"${(s.gateOptions ?? {}).mode === 'manual' ? '' : ' hidden'}>
          <label class="field"><span>Role verified members get</span><select name="gateRole">${option('', 'Pick a role', !(s.gateOptions ?? {}).roleId)}${guild.roles.map((r) => option(r.id, `@${r.name}`, r.id === (s.gateOptions ?? {}).roleId)).join('')}</select></label>
          <label class="field"><span>Channel for the Verify button</span><select name="gateChannel">${channelOptions(guild, (s.gateOptions ?? {}).channelId, 'Pick a channel')}</select></label>
        </div>
      </div>
      <div><h3>Raid reactions</h3>${reactions.map((m) => moduleSwitch(m, s.modules[m.key], locked)).join('')}
        <label class="field"><span>Raid cleanup</span><select name="cleanup">${cleanupOption('ask', 'Ask staff in the log channel')}${cleanupOption('kick', 'Kick them straight away')}${cleanupOption('ban', 'Ban them straight away')}</select></label>
      </div>
    </div>
    <h3>Limits</h3>
    <div class="grid kpis">${LIMITS.map(([key, label]) => `<label class="field"><span>${esc(label)}</span><input type="number" name="${key}" value="${esc(s.limits[key])}"${bound(key)}></label>`).join('')}</div>
    <h3>Trusted</h3>
    <p class="muted small">Protections never act on these roles and members, or on the server owner. Staff with Manage Messages are also left alone by the message checks. The bots already here were added the first time protection was set up; add any new ones, or anti-nuke may catch them.</p>
    <div class="grid">
      ${guild.roles.length ? `<label class="field"><span>Trusted roles</span><select name="trustedRoles" multiple size="${Math.min(6, guild.roles.length)}">${guild.roles.map((r) => (locked && !s.trusted.roles.includes(r.id) ? `<option value="${esc(r.id)}" disabled>@${esc(r.name)}</option>` : option(r.id, `@${r.name}`, s.trusted.roles.includes(r.id)))).join('')}</select>
        <span class="muted small">${locked ? 'Ctrl-click (⌘ on a Mac) to take a role off the list.' : 'Ctrl-click (⌘ on a Mac) to pick several.'}</span></label>` : ''}
      <label class="field"><span>Trusted members and bots (user IDs, one per line)</span><textarea name="trustedUsers" rows="4">${esc(s.trusted.users.join('\n'))}</textarea></label>
    </div>
    <button class="primary" type="submit">Save</button>
  </form>`;
}

/** A KPI tile; words (not one number) get a smaller size so they don't wrap one word per line. */
const tile = (label, value, words = false) => `<div class="card kpi"><div class="value${words ? ' text' : ''}">${esc(value)}</div><div class="label">${esc(label)}</div></div>`;

function backupsCard(guild) {
  const b = guild.settings.backups;
  const gone = b.missing.roles.length + b.missing.channels.length;
  return `<div class="card" id="backups">
    <h2>Backups</h2>
    <div class="grid kpis">
      ${tile('Backups kept', num(b.count))}
      ${tile('Latest backup', b.list[0] ? ago(b.list[0].at) : 'none', true)}
      ${tile('In the latest', b.list[0] ? `${num(b.list[0].roles)} roles · ${num(b.list[0].channels)} channels` : '—', true)}
      ${tile('Deleted since then', num(gone))}
    </div>
    ${gone ? `<p>Gone since the latest backup: ${[...b.missing.roles.map((n) => `@${esc(n)}`), ...b.missing.channels.map((n) => `#${esc(n)}`)].slice(0, 30).join(', ')}${gone > 30 ? ', …' : ''}</p>` : ''}
    ${b.list.length ? `<div class="table-wrap"><table><thead><tr><th>Taken</th><th>Why</th><th class="num">Roles</th><th class="num">Channels</th></tr></thead><tbody>
      ${b.list.map((x) => `<tr><td title="${esc(dateTime(x.at))}">${esc(ago(x.at))}</td><td>${esc(backupReason[x.reason] ?? x.reason)}</td><td class="num">${num(x.roles)}</td><td class="num">${num(x.channels)}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted">No backups yet. Switch on Backups, or take one now.</p>'}
    <p class="muted small">Backups keep channels, roles and permissions (the newest 10), not messages. A restore makes again whatever from the latest backup is gone, and leaves everything else alone. Restores by anyone but the server's owner bring roles back only with the permissions that person has, below their own role.</p>
    <div class="row" style="margin-bottom:14px"><button id="backupnow">Back up now</button></div>
    ${gone ? `<label class="field"><span>Type <b>${esc(guild.name)}</b> to restore the ${num(gone)} deleted role(s) and channel(s)</span><input type="text" id="restoreconfirm" autocomplete="off" spellcheck="false"></label>
      <button class="danger" id="restore" disabled>Restore</button>` : ''}
  </div>`;
}

function incidentsCard(s) {
  return `<div class="card"><h2>Recent raids</h2>
    ${s.incidents.length ? `<div class="table-wrap"><table><thead><tr><th>Started</th><th>What</th><th class="num">Joined</th><th class="num">Actions</th><th>Lasted</th></tr></thead><tbody>
      ${s.incidents.map((i) => `<tr><td title="${esc(dateTime(i.startedAt))}">${esc(ago(i.startedAt))}</td><td>${raidKind(i.kind)}</td><td class="num">${num(i.joined)}</td><td class="num">${num(i.actions)}</td><td>${esc(duration(i.endedAt - i.startedAt))}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted">No raids yet.</p>'}
  </div>`;
}

export async function security(main, ctx) {
  const { guildId } = ctx;
  main.innerHTML = loading;
  const guild = await api(`/api/guilds/${guildId}`);
  const s = guild.settings.security;
  const rerender = () => security(main, ctx);
  const locked = ownerOnly(guild, ctx.me);
  if (!guild.features.security || !s) {
    main.innerHTML = `${notices(guild)}<div class="card"><h2>Raid protection</h2><p class="muted">Turned off in the bot's .env.</p></div>`;
    return;
  }
  main.innerHTML = `${notices(guild)}
    ${s.roleTop ? '' : `<div class="banner warn">The bot's role (<b>@${esc(s.botRole)}</b>) isn't at the top. ${ROLE_HINT_HTML}</div>`}
    ${s.hasLogChannel ? '' : '<div class="banner warn">There\'s no log channel, so raid alerts and the cleanup offer have nowhere to go. Set one in Settings.</div>'}
    <div class="stack">
      <div class="card"><h2>Right now</h2>
        <p>${s.raid ? `🚨 <b>Raid mode is on</b> (${raidKind(s.raid.kind).toLowerCase()}, started ${esc(ago(s.raid.startedAt))}, ${num(s.raid.joined)} joined). It ends ${esc(ago(s.raid.until))}.` : '✅ No raid going on.'}</p>
        <p>${s.lockdown ? `🔒 <b>Locked down</b> since ${esc(ago(s.lockdown.since))}${s.lockdown.auto ? ', until the raid ends' : ''}.` : 'Not locked down.'}</p>
        <div class="row">${s.lockdown ? '<button class="primary" id="lockdown" data-on="0">End lockdown</button>' : '<button class="danger" id="lockdown" data-on="1">Lock down now</button>'}
          <span class="muted small">Lockdown stops @everyone posting, raises verification to High and pauses invites, then puts them back.</span></div>
      </div>
      ${securityForm(guild, s, locked)}
      ${backupsCard(guild)}
      ${incidentsCard(s)}
    </div>`;

  main.querySelector('#lockdown').addEventListener('click', (e) => {
    const on = e.target.dataset.on === '1';
    if (on && !confirm('Lock the server down now?')) return;
    act(e.target, guildId, 'security.lockdown', { on }, rerender);
  });
  main.querySelector('#security').addEventListener('submit', (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const modules = Object.fromEntries(s.modulesInfo.map((m) => [m.key, false]));
    for (const box of e.target.querySelectorAll('[name=module]:checked')) modules[box.value] = true;
    const limits = { cleanup: f.cleanup.value, ...Object.fromEntries(LIMITS.map(([key]) => [key, Number(f[key].value)])) };
    const trusted = {
      roles: [...(f.trustedRoles?.selectedOptions ?? [])].map((o) => o.value),
      users: f.trustedUsers.value.split(/[\s,]+/).filter(Boolean),
    };
    const newUsers = trusted.users.filter((id) => /^\d{17,20}$/.test(id) && !s.trusted.users.includes(id));
    if (locked && newUsers.length) return toast(`Only the server's owner can trust more members. ${OWNER_ONLY_WHY}`, true);
    const gateOptions = f.gateMode.value === 'manual' ? { mode: 'manual', roleId: f.gateRole.value, channelId: f.gateChannel.value } : { mode: 'auto' };
    if (gateOptions.mode === 'manual' && (!gateOptions.roleId || !gateOptions.channelId)) return toast('Pick the role and channel for the join gate.', true);
    if (modules.joinGate && gateOptions.mode === 'auto' && (!s.modules.joinGate || (s.gateOptions ?? {}).mode !== 'auto') && !confirm('Turning on the join gate makes a Verified role and a #verify channel, gives everyone already here the role, and hides the server from @everyone until they verify. Go ahead?')) return;
    act(e.submitter, guildId, 'security.update', { modules, limits, trusted, gateOptions }, rerender);
  });
  // Says why a looser limit is refused, instead of the browser's plain "must be less than".
  for (const input of main.querySelectorAll('#security input[data-now]')) {
    input.addEventListener('input', () => {
      const looser = (Number(input.value) - Number(input.dataset.now)) * Number(input.dataset.looser) > 0;
      input.setCustomValidity(looser ? `Only the server's owner can set this ${input.dataset.looser === '1' ? 'above' : 'below'} ${input.dataset.now}.` : '');
    });
  }
  main.querySelector('[name=gateMode]').addEventListener('change', (e) => {
    main.querySelector('#gatemanual').hidden = e.target.value !== 'manual';
  });
  main.querySelector('#backupnow').addEventListener('click', (e) => act(e.target, guildId, 'security.backup', {}, rerender));
  const input = main.querySelector('#restoreconfirm');
  const restore = main.querySelector('#restore');
  input?.addEventListener('input', () => {
    input.dataset.dirty = '1';
    restore.disabled = input.value !== guild.name;
  });
  restore?.addEventListener('click', () => {
    if (!confirm('Restore the deleted roles and channels from the latest backup?')) return;
    act(restore, guildId, 'security.restore', { confirm: input.value }, rerender);
  });
}

// ---------------------------------------------------------------------------
//   Moderation
// ---------------------------------------------------------------------------

export async function moderation(main, ctx) {
  const { guildId, query } = ctx;
  main.innerHTML = loading;
  const guild = await api(`/api/guilds/${guildId}`);
  const filter = query.get('tickets') ?? 'open';
  const tickets = guild.tickets.list.filter((t) => (filter === 'all' ? true : filter === 'open' ? t.status !== 'archived' : t.status === filter));
  const c = guild.tickets.counts;
  // A server's transcripts all share one deletion date, so any ticket's tells it.
  const purgeAt = guild.tickets.list.find((t) => t.transcript)?.transcript.expiresAt ?? null;

  const warningRows = guild.warnings
    .map(
      (w) => `<tr><td><b>${esc(w.username)}</b><div class="muted small">${esc(w.userId)}</div></td>
        <td>${w.warnings
          .map((x) => `<div class="row" style="justify-content:space-between;margin-bottom:4px"><span>${esc(x.reason || 'No reason given')} <span class="muted small">· ${esc(x.moderator)} · ${esc(ago(x.at))}</span></span>
            <button class="small" data-remove="${esc(w.userId)}" data-at="${esc(x.at)}">Remove</button></div>`)
          .join('')}</td>
        <td class="num">${w.warnings.length}</td>
        <td><button class="small danger" data-clear="${esc(w.userId)}" data-name="${esc(w.username)}">Clear all</button></td></tr>`,
    )
    .join('');

  const tabs = [['open', `Open (${(c.pending ?? 0) + (c.active ?? 0)})`], ['pending', `Unclaimed (${c.pending ?? 0})`], ['active', `Claimed (${c.active ?? 0})`], ['archived', `Closed (${c.archived ?? 0})`], ['all', 'All']]
    .map(([k, label]) => `<a class="button${k === filter ? ' primary' : ''}" href="#/g/${esc(guildId)}/moderation?tickets=${k}">${esc(label)}</a>`)
    .join('');

  main.innerHTML = `${notices(guild)}
    <div class="stack">
      <div class="card"><h2>Warnings</h2>
        ${guild.warnings.length
          ? `<div class="table-wrap"><table><thead><tr><th>Member</th><th>Warnings</th><th class="num">Count</th><th></th></tr></thead><tbody>${warningRows}</tbody></table></div>`
          : '<div class="empty">Nobody has been warned.</div>'}
      </div>
      <div class="card"><h2>Tickets</h2>
        ${guild.settings.tickets
          ? `<div class="row" style="margin-bottom:12px">${tabs}</div>
            ${tickets.length
              ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Subject</th><th>Status</th><th>Opened by</th><th>Claimed by</th><th>Opened</th><th>Closed</th><th>Transcript</th></tr></thead><tbody>${tickets
                  .map((t) => `<tr><td>${String(t.number).padStart(4, '0')}</td><td>${t.type ? `<span class="muted small">${esc(t.type)}</span><br>` : ''}${esc(t.subject)}</td><td><span class="tag ${esc(t.status)}">${esc(t.status.toUpperCase())}</span></td>
                    <td>${esc(t.opener)}</td><td>${esc(t.claimer ?? '—')}</td><td title="${esc(dateTime(t.createdAt))}">${esc(ago(t.createdAt))}</td><td>${t.closedAt ? esc(ago(t.closedAt)) : '—'}</td>
                    <td>${t.transcript ? `<button class="small" data-transcript="${esc(t.number)}">Send to me</button>` : '<span class="muted small">—</span>'}</td></tr>`)
                  .join('')}</tbody></table></div>
                <p class="muted small">Tickets are handled in their Discord channels. <b>Send to me</b> messages a closed ticket's transcript to you on Discord, or use <code>/ticket export</code>.
                  ${purgeAt ? `All of this server's transcripts are deleted together <b title="${esc(dateTime(purgeAt))}">${esc(ago(purgeAt))}</b> (${esc(dateTime(purgeAt))}); the next one after that starts a new 30-day countdown.` : 'Transcripts are kept for 30 days from the first one, then all deleted together.'}</p>`
              : '<div class="empty">No tickets here.</div>'}`
          : '<div class="empty">Tickets aren\'t set up in this server.</div>'}
      </div>
    </div>`;

  main.querySelectorAll('[data-clear]').forEach((b) =>
    b.addEventListener('click', () => {
      if (!confirm(`Clear all warnings for ${b.dataset.name}?`)) return;
      act(b, guildId, 'warnings.clear', { userId: b.dataset.clear }, () => moderation(main, ctx));
    }),
  );
  main.querySelectorAll('[data-remove]').forEach((b) =>
    b.addEventListener('click', () => act(b, guildId, 'warnings.remove', { userId: b.dataset.remove, at: Number(b.dataset.at) }, () => moderation(main, ctx))),
  );
  main.querySelectorAll('[data-transcript]').forEach((b) =>
    b.addEventListener('click', () => act(b, guildId, 'tickets.transcript', { number: Number(b.dataset.transcript) })),
  );
}

// ---------------------------------------------------------------------------
//   Logs
// ---------------------------------------------------------------------------

export async function logs(main, { guildId, query }) {
  const q = query.get('q') ?? '';
  main.innerHTML = `<form class="row" id="search" style="margin-bottom:16px">
      <input type="search" name="q" placeholder="Search titles, names, messages…" value="${esc(q)}" style="flex:1;min-width:200px">
      <button class="primary">Search</button></form>
    <p class="muted small">Everything the bot logged, kept for 90 days. Deleted-message transcripts stay in the Discord log channel.</p>
    <div id="entries">${loading}</div><div class="row" style="justify-content:center"><button id="more" class="hidden">Load more</button></div>`;

  main.querySelector('#search').addEventListener('submit', (e) => {
    e.preventDefault();
    const value = e.target.elements.q.value.trim();
    location.hash = `#/g/${guildId}/logs${value ? `?q=${encodeURIComponent(value)}` : ''}`;
  });

  const list = main.querySelector('#entries');
  const more = main.querySelector('#more');
  let before = '';
  let first = true;
  async function page() {
    more.disabled = true;
    const { entries } = await api(`/api/guilds/${guildId}/logs?limit=50${before ? `&before=${before}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
    if (first) list.innerHTML = entries.length ? '' : `<div class="empty">${q ? 'Nothing matches that search.' : 'No log entries yet.'}</div>`;
    first = false;
    list.insertAdjacentHTML('beforeend', entries.map(logEntry).join(''));
    before = entries.at(-1)?.id ?? before;
    more.classList.toggle('hidden', entries.length < 50);
    more.disabled = false;
  }
  more.addEventListener('click', () => page().catch((err) => toast(err.message, true)));
  await page();
}

// ---------------------------------------------------------------------------
//   Music
// ---------------------------------------------------------------------------

export async function music(main, ctx) {
  const { guildId } = ctx;
  if (!main.querySelector('#music')) main.innerHTML = loading;
  const guild = await api(`/api/guilds/${guildId}`);
  const m = guild.music;

  if (!guild.features.music) {
    main.innerHTML = `<div class="card"><div class="empty">Music is turned off in the bot's .env.</div></div>`;
    return;
  }
  if (!m?.current) {
    main.innerHTML = `${notices(guild)}<div class="card" id="music"><div class="empty">Nothing is playing. Start something with <code>/play</code> in Discord.</div></div>`;
    return;
  }

  const position = m.paused ? m.position : m.position + (Date.now() - m.at);
  const pct = m.current.duration ? Math.min(100, (position / m.current.duration) * 100) : 100;
  main.innerHTML = `${notices(guild)}
    <div class="stack" id="music">
      <div class="card"><div class="now">
        ${m.current.artwork ? `<img src="${esc(m.current.artwork)}" alt="">` : '<img alt="">'}
        <div style="flex:1;min-width:0">
          <div class="muted small">${m.paused ? 'Paused' : 'Now playing'}${m.voiceChannel ? ` in 🔊 ${esc(m.voiceChannel)}` : ''}</div>
          <h2 style="margin:2px 0"><a href="${esc(m.current.uri)}" target="_blank" rel="noopener">${esc(m.current.title)}</a></h2>
          <div class="muted">${esc(m.current.author)}</div>
          <div class="progress"><div style="width:${pct}%"></div></div>
          <div class="muted small">${esc(duration(position))} / ${esc(duration(m.current.duration))}</div>
        </div></div>
        <div class="row" style="margin-top:14px">
          <button data-cmd="${m.paused ? 'music.resume' : 'music.pause'}">${m.paused ? '▶ Resume' : '⏸ Pause'}</button>
          <button data-cmd="music.skip">⏭ Skip</button>
          <button data-cmd="music.shuffle">🔀 Shuffle</button>
          <button data-cmd="music.stop" class="danger">⏹ Stop</button>
          <label class="row small">Volume <input type="range" id="volume" min="1" max="150" value="${esc(m.volume)}"> <span id="vol">${esc(m.volume)}%</span></label>
          <label class="row small">Loop <select id="loop">${['off', 'track', 'queue'].map((k) => option(k, k, k === m.repeat)).join('')}</select></label>
        </div>
      </div>
      <div class="card"><h2>Up next (${num(m.queueLength)})</h2>
        ${m.queue.length
          ? `<div class="table-wrap"><table><tbody>${m.queue.map((t, i) => `<tr><td class="muted" style="width:2.5em">${i + 1}</td><td>${esc(t.title)}<div class="muted small">${esc(t.author)}</div></td><td class="num">${esc(duration(t.duration))}</td></tr>`).join('')}</tbody></table></div>`
          : '<div class="empty">The queue is empty.</div>'}
      </div>
    </div>`;

  const reload = () => music(main, ctx);
  main.querySelectorAll('[data-cmd]').forEach((b) =>
    b.addEventListener('click', () => {
      if (b.dataset.cmd === 'music.stop' && !confirm('Stop the music and leave the voice channel?')) return;
      act(b, guildId, b.dataset.cmd, {}, reload);
    }),
  );
  const volume = main.querySelector('#volume');
  volume.addEventListener('input', () => (main.querySelector('#vol').textContent = `${volume.value}%`));
  volume.addEventListener('change', () => act(null, guildId, 'music.volume', { volume: Number(volume.value) }, reload));
  main.querySelector('#loop').addEventListener('change', (e) => act(null, guildId, 'music.loop', { mode: e.target.value }, reload));
}

// ---------------------------------------------------------------------------
//   The bot itself
// ---------------------------------------------------------------------------

/** One server's records on a searched member. */
function searchServer(s, me) {
  const a = s.activity;
  const parts = [];
  if (a) {
    parts.push(`<div><b>Activity</b>${num(a.last30)} messages in the last 30 days · ${num(a.messages)} in all · ${num(a.reactions)} reactions · active ${num(a.activeDaysLast30)} of the last 30 days${a.last ? ` · last active ${esc(ago(a.last))}` : ''}</div>`);
  }
  const detail = memberDetail(a ?? {}, s.voice, s.games);
  if (s.connection) {
    parts.push(`<div><b>Closest connections</b>${s.connection.top.map((t) => `${esc(t.username)} <span class="muted">${num(t.score)}</span>`).join(' · ') || '—'}${s.connection.group ? ` <span class="muted">· Group ${num(s.connection.group)}</span>` : ''}</div>`);
  }
  if (s.warnings.length) {
    parts.push(`<div><b>Warnings (${num(s.warnings.length)})</b>${s.warnings.map((w) => `${esc(w.reason)} <span class="muted">· by ${esc(w.moderator)} · ${esc(dateTime(w.at))}</span>`).join('\n')}</div>`);
  }
  if (s.tickets.length) {
    parts.push(`<div><b>Tickets (${num(s.tickets.length)})</b>${s.tickets.map((t) => `#${num(t.number)} ${esc(t.subject)} <span class="muted">· ${esc(t.status)} · ${esc(dateTime(t.createdAt))}</span>`).join('\n')}</div>`);
  }
  const link = me.guilds.some((g) => g.id === s.guild.id) ? `<a href="#/g/${esc(s.guild.id)}/overview">${esc(s.guild.name)}</a>` : esc(s.guild.name);
  return `<div class="card"><h3>${link}</h3>
    ${parts.length ? `<div class="log" style="border-left-color:var(--accent)"><div class="fields" style="grid-template-columns:1fr">${parts.join('')}</div></div>` : ''}
    ${detail.includes('Nothing else recorded') ? '' : detail}
    ${s.logs.length ? `<details style="margin-top:8px"><summary>Recent log entries (${num(s.logs.length)})</summary>${s.logs.map(logEntry).join('')}</details>` : ''}
  </div>`;
}

export async function search(main, { me, query }) {
  const q = query.get('q') ?? '';
  const scope = me.user.isOwner ? 'every server the bot is in' : 'the servers you manage';
  main.innerHTML = `<h1>Find a member</h1>
    <p class="muted small">Search by name or Discord user ID across ${esc(scope)}. Shows what each server has on them: activity, voice, games, connections, warnings, tickets and log entries.</p>
    <form class="row" id="usersearch" style="margin-bottom:16px">
      <input type="search" name="q" placeholder="Name or user ID…" value="${esc(q)}" style="flex:1;min-width:200px" autofocus>
      <button class="primary">Search</button>
    </form>
    <div id="results"></div>`;
  main.querySelector('#usersearch').addEventListener('submit', (e) => {
    e.preventDefault();
    const value = e.target.elements.q.value.trim();
    location.hash = `#/search${value ? `?q=${encodeURIComponent(value)}` : ''}`;
  });
  if (!q) return;

  const box = main.querySelector('#results');
  box.innerHTML = loading;
  const { people, servers } = await api(`/api/search?q=${encodeURIComponent(q)}`);
  if (!people.length) {
    box.innerHTML = `<div class="empty">Nobody matching "${esc(q)}" in ${num(servers)} server${servers === 1 ? '' : 's'}. Only members with recorded statistics, warnings or log entries can be found.</div>`;
    return;
  }
  box.innerHTML = people
    .map((p) => `<div class="card" style="margin-bottom:16px"><h2>${esc(p.username)} <span class="muted small">${esc(p.userId)}</span></h2>
      <div class="grid">${p.servers.map((s) => searchServer(s, me)).join('')}</div></div>`)
    .join('');
}

export async function bot(main) {
  main.innerHTML = loading;
  const { bot: b } = await api('/api/me');
  const uptime = b.startedAt ? ago(b.startedAt).replace(' ago', '') : '—';
  const feature = (on, label) => `<span class="pill ${on ? 'good' : ''}">${esc(label)}</span>`;
  const f = b.features ?? {};

  main.innerHTML = `<div class="stack">
    <div class="card"><div class="header-row">${b.avatar ? `<img class="avatar lg" src="${esc(b.avatar)}" alt="">` : ''}
      <div><h1 style="margin:0">${esc(b.tag ?? 'DaemonBot')}</h1>
      <span class="pill ${b.online ? 'good' : 'bad'}">${b.online ? 'Online' : `Offline · last seen ${esc(ago(b.lastSeen))}`}</span></div></div></div>
    <div class="grid kpis">
      <div class="card kpi"><div class="value">${esc(b.online ? uptime : '—')}</div><div class="label">Running for</div></div>
      <div class="card kpi"><div class="value">${b.ping >= 0 ? `${num(b.ping)} ms` : '—'}</div><div class="label">Discord latency</div></div>
      <div class="card kpi"><div class="value">${num(b.guildCount)}</div><div class="label">Servers</div></div>
      <div class="card kpi"><div class="value">${num(b.memberCount)}</div><div class="label">Members across them</div></div>
      <div class="card kpi"><div class="value">${num(b.memoryMb)} MB</div><div class="label">Memory</div></div>
    </div>
    <div class="card"><h2>Features</h2><div class="row">
      ${feature(f.serverLogs, 'Server logs')}${feature(f.wordFilter, 'Word filter')}${feature(f.gameTracking, 'Game tracking')}${feature(f.voiceTracking, 'Voice tracking')}${feature(f.activityTracking, 'Activity tracking')}${feature(f.connectionTracking, 'Connection tracking')}${feature(f.levels, 'Levels')}
      ${feature(f.music, 'Music')}${feature(f.messageQuotes, 'Message previews')}
      ${b.lavalink ? `<span class="pill ${b.lavalink.connected ? 'good' : 'bad'}">Lavalink ${b.lavalink.connected ? 'connected' : 'not connected'}</span>` : ''}
    </div><p class="muted small">Turned on and off in the bot's .env file; restart the bot after changing it. Node ${esc(b.node ?? '')}.</p></div>
  </div>`;
}

// ---------------------------------------------------------------------------
//   Owner panel (the bot's owners only; the worker refuses everyone else)
// ---------------------------------------------------------------------------

const onOff = (on) => `<span class="pill ${on ? 'good' : ''}">${on ? 'On' : 'Off'}</span>`;

function serversCard(servers) {
  if (!servers.length) return '<div class="card wide"><h2>All servers</h2><div class="empty">The bot hasn\'t reported any servers yet.</div></div>';
  const total = (key) => servers.reduce((n, s) => n + s.counts[key], 0);
  const access = (s) => `<button class="small${s.statsAccess ? ' primary' : ''}" data-access="${esc(s.id)}" data-allowed="${s.statsAccess ? '1' : ''}"
      title="${s.statsAccess ? `Allowed ${esc(ago(s.statsAccessSince))}. Click to stop.` : 'Click to let this server\'s admins see its activity and connections.'}">${s.statsAccess ? 'Allowed' : 'Not allowed'}</button>`;
  const row = (s) => `<tr>
      <td><a href="#/g/${esc(s.id)}/overview">${esc(s.name)}</a><div class="muted small">${esc(s.id)}</div></td>
      <td class="num">${num(s.memberCount)}</td>
      <td class="num">${num(s.counts.activity)}</td><td class="num">${num(s.counts.voice)}</td><td class="num">${num(s.counts.games)}</td>
      <td class="num">${num(s.counts.pairs)}<span class="muted"> / ${num(s.counts.groups)}</span></td>
      <td>${access(s)}</td>
      <td class="num">${num(s.counts.statDays)}</td>
      <td>${s.updatedAt ? esc(ago(s.updatedAt)) : '—'}</td>
      <td><button class="small" data-raw="${esc(s.id)}">Raw data</button></td></tr>
    <tr class="rawrow" data-for="${esc(s.id)}" hidden><td colspan="10"><div class="small muted">Statistics:
      activity ${onOff(s.settings.activityTracking)} voice ${onOff(s.settings.voiceTracking)} games ${onOff(s.settings.gameTracking)}
      connections ${onOff(s.settings.connectionTracking)} levels ${onOff(s.settings.levels)}</div><div class="rawbox"></div></td></tr>`;
  return `<div class="card wide"><h2>All servers</h2>
    <p class="muted small">The statistics the panel holds for each server the bot is in. Click a server to open its pages; you can open every server's pages. Raw data is the server's full latest report from the bot. Members with stats: activity · voice · games. Connections: pairs / groups (the 100 strongest pairs are kept). Stats: days of server totals.</p>
    <p class="muted small"><b>Admins see activity and connections:</b> a server's admins only get the Activity and Connections tabs, and those details in member search, once you allow it here. You always see it.</p>
    <div class="table-wrap"><table><thead><tr><th>Server</th><th class="num">Members</th><th class="num">Activity</th><th class="num">Voice</th><th class="num">Games</th><th class="num">Connections</th><th>Admins see activity and connections</th><th class="num">Stats</th><th>Last report</th><th></th></tr></thead>
    <tbody>${servers.map(row).join('')}
      <tr><td><b>All ${num(servers.length)} servers</b></td><td class="num">${num(servers.reduce((n, s) => n + (s.memberCount ?? 0), 0))}</td>
      <td class="num">${num(total('activity'))}</td><td class="num">${num(total('voice'))}</td><td class="num">${num(total('games'))}</td>
      <td class="num">${num(total('pairs'))}<span class="muted"> / ${num(total('groups'))}</span></td>
      <td class="small muted">${num(servers.filter((s) => s.statsAccess).length)} allowed</td><td></td><td></td><td></td></tr></tbody></table></div></div>`;
}

/** The "Admins see activity and connections" switches. The worker applies them at once; no need to wait for the bot. */
function wireStatsAccess(main, rerender) {
  main.querySelectorAll('[data-access]').forEach((button) =>
    button.addEventListener('click', async () => {
      button.disabled = true;
      try {
        const { message } = await api('/api/owner/stats-access', { method: 'POST', body: { guildId: button.dataset.access, allowed: !button.dataset.allowed } });
        toast(message);
        await rerender();
      } catch (err) {
        toast(err.message, true);
        button.disabled = false;
      }
    }),
  );
}

/** Shows (and offers to download) one server's latest report, loaded when first opened. */
function wireRawData(main) {
  main.querySelectorAll('[data-raw]').forEach((button) =>
    button.addEventListener('click', async () => {
      const id = button.dataset.raw;
      const row = main.querySelector(`.rawrow[data-for="${CSS.escape(id)}"]`);
      row.hidden = !row.hidden;
      if (row.hidden) return delete row.dataset.dirty;
      row.dataset.dirty = '1'; // keeps the page from refreshing while it's open
      const box = row.querySelector('.rawbox');
      if (box.dataset.loaded) return;
      box.innerHTML = loading;
      try {
        const data = await api(`/api/guilds/${id}`);
        delete data.bot;
        const text = JSON.stringify(data, null, 2);
        const href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
        box.innerHTML = `<div class="row" style="margin:8px 0"><a class="button small" href="${href}" download="daemonbot-${esc(id)}.json">Download JSON</a></div>
          <pre style="max-height:420px;overflow:auto;white-space:pre-wrap;word-break:break-word">${esc(text)}</pre>`;
        box.dataset.loaded = '1';
      } catch (err) {
        box.innerHTML = `<div class="banner bad">${esc(err.message)}</div>`;
      }
    }),
  );
}

async function ownerConnectionResults(box, q) {
  box.innerHTML = loading;
  const { servers, searched } = await api(`/api/owner/connections?q=${encodeURIComponent(q)}`);
  box.innerHTML = servers.length
    ? servers
        .map((s) => `<div class="card wide" style="margin-bottom:16px"><h2><a href="#/g/${esc(s.guild.id)}/connections?q=${encodeURIComponent(q)}">${esc(s.guild.name)}</a></h2>${connectionsGrid(s, `Nothing involving "${q}".`)}</div>`)
        .join('')
    : `<div class="empty">Nothing involving "${esc(q)}" in the connections of ${num(searched)} server${searched === 1 ? '' : 's'}.</div>`;
}

function wireOptOuts(main) {
  const optBox = main.querySelector('#optouts');
  const optId = optBox.querySelector('#optoutid');
  optId.addEventListener('input', () => (optId.dataset.dirty = '1')); // keeps the page from refreshing over the entry
  const clearId = () => {
    optId.value = '';
    delete optId.dataset.dirty;
  };
  const optGuild = optBox.querySelector('#optoutguild');
  for (const [button, type] of [['#optoutadd', 'optout.add'], ['#optoutremove', 'optout.remove']]) {
    optBox.querySelector(button).addEventListener('click', (e) => {
      if (!optGuild.value) return toast('Pick the server first.', true);
      act(e.target, optGuild.value, type, { userId: optId.value.trim() }, clearId);
    });
  }
}

async function loadWordList(box) {
  const { text, updatedAt } = await api('/api/wordlist');
  if (text == null) {
    box.innerHTML = '<h2>Word filter list</h2><div class="empty">The bot hasn\'t sent its word list yet.</div>';
    return;
  }
  box.innerHTML = `<h2>Word filter list</h2>
    <p class="muted small">One word or phrase per line; <code>#</code> starts a comment; a trailing <code>*</code> also matches longer words. Applies to every server. Last read from the bot ${esc(ago(updatedAt))}.</p>
    <textarea id="wordtext" spellcheck="false">${esc(text)}</textarea>
    <div class="row" style="margin-top:10px"><button class="primary" id="savewords">Save word list</button></div>`;
  const area = box.querySelector('#wordtext');
  area.addEventListener('input', () => (area.dataset.dirty = '1')); // keeps the page from refreshing over the edit
  box.querySelector('#savewords').addEventListener('click', (e) =>
    act(e.target, null, 'wordlist.set', { text: area.value }, () => delete area.dataset.dirty),
  );
}

export async function owner(main, { me, query }) {
  const q = query.get('q') ?? '';
  main.innerHTML = loading;
  const { servers } = await api('/api/owner/servers');
  main.innerHTML = `<h1>Owner Panel</h1>
    <p class="muted small">Only the bot's owners see this page. Server admins only ever see their own servers.</p>
    <div class="grid">
      ${serversCard(servers)}
      <div class="card wide" id="ownerconn"><h2>Search connections in every server</h2>
        <p class="muted small">Groups, pairs and closest connections involving a member, in every server the bot is in. A server's admins can only search their own server's connections, and only once you allow it above.</p>
        ${searchForm('#/owner', q, 'Name or user ID…')}<div id="connresults"></div></div>
      <div class="card wide" id="optouts"><h2>Statistics opt-outs</h2>
        <p class="muted small">For members who emailed to opt out (Privacy Policy, section 7). Each server is requested separately: opting out deletes their activity, voice, game, connection and level statistics in the chosen server and stops collecting them there. Check that the request comes from the account's owner first. When a server's administrators ask to turn statistics off for the whole server, switch them off in that server's Settings.</p>
        <div class="row"><select id="optoutguild"><option value="">Server…</option>${me.guilds.map((g) => `<option value="${esc(g.id)}">${esc(g.name)}</option>`).join('')}</select>
        <input type="text" id="optoutid" inputmode="numeric" placeholder="Discord user ID" autocomplete="off">
        <button class="primary" id="optoutadd">Opt out</button><button id="optoutremove">Undo opt-out</button></div></div>
      <div class="card wide" id="words"><h2>Word filter list</h2><div class="empty">Loading…</div></div>
    </div>`;
  wireRawData(main);
  wireStatsAccess(main, () => owner(main, { me, query }));
  wireSearchForm(main);
  wireOptOuts(main);
  await Promise.all([q ? ownerConnectionResults(main.querySelector('#connresults'), q) : null, loadWordList(main.querySelector('#words'))]);
}

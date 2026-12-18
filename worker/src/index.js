/**
 * DaemonBot control panel relay.
 *
 * The panel (a static github.io site) and the bot never talk directly: the bot
 * runs on a home PC with nothing exposed, so it calls in here every few seconds
 * with what it knows and collects what the panel has asked it to do.
 *
 *   /auth/*   Discord sign-in for panel users
 *   /api/*    the panel's API (Bearer session token)
 *   /bot/sync the bot's heartbeat (Bearer BOT_SECRET)
 */

const DAY = 24 * 60 * 60 * 1000;
const SESSION_MS = 7 * DAY;
const OFFLINE_AFTER_MS = 60_000;
const RESEND_AFTER_MS = 60_000;
const DISCORD = 'https://discord.com/api/v10';

// Discord permission bits that let someone manage a server from the panel.
const ADMINISTRATOR = 0x8n;
const MANAGE_GUILD = 0x20n;

/**
 * Every change the panel can ask for, and who may ask. The bot has the matching
 * handlers in src/panel/commands.js; `npm run sweep` checks the three lists agree.
 */
const COMMANDS = {
  'settings.update': 'guild',
  'tickets.update': 'guild',
  'tickets.transcript': 'guild',
  'statchannels.set': 'guild',
  'tempvoice.setup': 'guild',
  'tempvoice.remove': 'guild',
  'tickets.setup': 'guild',
  'levels.update': 'guild',
  'levelimport.preview': 'guild',
  'levelimport.apply': 'guild',
  'levelimport.cancel': 'guild',
  'levelimport.undo': 'guild',
  'roles.setup': 'guild',
  'staff.setup': 'guild',
  'community.setup': 'guild',
  'setup.full': 'guild',
  'setup.reset': 'guild',
  'security.update': 'guild',
  'security.lockdown': 'guild',
  'security.backup': 'guild',
  'security.restore': 'guild',
  'terms.accept': 'guild',
  'terms.decline': 'guild',
  'warnings.clear': 'guild',
  'warnings.remove': 'guild',
  'music.pause': 'guild',
  'music.resume': 'guild',
  'music.skip': 'guild',
  'music.stop': 'guild',
  'music.shuffle': 'guild',
  'music.volume': 'guild',
  'music.loop': 'guild',
  'wordlist.set': 'owner',
  'optout.add': 'owner',
  'optout.remove': 'owner',
};

// Changes that carry a file, and how large it may be (bytes of JSON, as UTF-8). Everything else: 100,000.
// A level import is the other bot's spreadsheet export: up to 50,000 rows (MAX_ROWS in the bot) of about
// 31–34 bytes each as JSON, which stays under D1's 2,000,000-byte row limit.
const LARGE_PAYLOADS = { 'levelimport.preview': 1_800_000 };
// The same, as an SQL list for "type IN (…)". The names are fixed here, never from a request.
const FILE_TYPES_SQL = Object.keys(LARGE_PAYLOADS).map((type) => `'${type}'`).join(', ');
// Changes one person (other than an owner) may have waiting for the bot at once, of which one may carry a file.
const MAX_WAITING = 10;

// Statistics are switched on and off at a server's request by email, like a member's opt-out, so only
// the owner can change these settings.
const TRACKERS = ['gameTracking', 'voiceTracking', 'activityTracking', 'connectionTracking'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      const response = await route(request, env, url);
      for (const [k, v] of Object.entries(cors)) response.headers.set(k, v);
      return response;
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status, cors);
      console.error(err);
      return json({ error: 'Something went wrong on the server.' }, 500, cors);
    }
  },

  // Daily cleanup (see [triggers] in wrangler.toml).
  async scheduled(_event, env) {
    const now = Date.now();
    await env.DB.batch([
      env.DB.prepare('DELETE FROM logs WHERE at < ?').bind(now - 90 * DAY),
      env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
      env.DB.prepare('DELETE FROM oauth_states WHERE created_at < ?').bind(now - DAY),
      env.DB.prepare('DELETE FROM commands WHERE created_at < ?').bind(now - 30 * DAY),
    ]);
    await env.DB.batch(rollUpStats(env, now));
  },
};

// ---------------------------------------------------------------------------
//   Rolling up older statistics
// ---------------------------------------------------------------------------

// Daily rows are kept this long, then rolled into weeks; weeks this long, then rolled into months.
const DAILY_DAYS = 90;
const WEEKLY_DAYS = 400;
// In rolled-up rows, a breakdown (channels, commands, logged events) keeps this many keys; the rest are added up as '(other)'.
const TOP_KEYS = 25;
// Levels rather than counts: rolled up as the average over the time covered, not the sum.
const LEVELS = ['members'];

// The week a day belongs to starts on its Monday, or on the 1st if the month began later that week.
const weekOf = (day) => `max(date(${day}, '-6 days', 'weekday 1'), date(${day}, 'start of month'))`;
/** How many days a stats row covers, in SQL. */
const DAYS_COVERED = `CASE grain WHEN 'd' THEN 1
  WHEN 'w' THEN julianday(min(date(day, '+1 day', 'weekday 1'), date(day, 'start of month', '+1 month'))) - julianday(day)
  ELSE julianday(date(day, '+1 month')) - julianday(day) END`;

/**
 * Rolls rows of one grain older than `before` into the next. Counts are added up, so totals over any range stay
 * exact (active_users becomes person-days: divide by the days covered for the daily average); levels like the
 * member count are averaged, weighted by the days each row covers.
 */
function rollUp(env, { from, to, bucket, before, where = '' }) {
  const levels = LEVELS.map((m) => `'${m}'`).join(', ');
  return [
    env.DB.prepare(
      `INSERT INTO stats (guild_id, grain, day, metric, key, value)
       SELECT guild_id, '${to}', bucket, metric, CASE WHEN place <= ${TOP_KEYS} THEN key ELSE '(other)' END, sum(total)
       FROM (
         SELECT *, row_number() OVER (PARTITION BY guild_id, bucket, metric ORDER BY total DESC, key) AS place
         FROM (SELECT guild_id, ${bucket} AS bucket, metric, key, sum(value) AS total FROM stats
               WHERE grain = '${from}' AND day < ?1 AND metric NOT IN (${levels}) ${where} GROUP BY 1, 2, 3, 4)
       ) WHERE true
       GROUP BY 1, 3, 4, 5
       ON CONFLICT (guild_id, grain, day, metric, key) DO UPDATE SET value = value + excluded.value`,
    ).bind(before),
    env.DB.prepare(
      `INSERT INTO stats (guild_id, grain, day, metric, key, value)
       SELECT guild_id, '${to}', ${bucket} AS bucket, metric, key, CAST(round(sum(value * (${DAYS_COVERED})) / sum(${DAYS_COVERED})) AS INTEGER)
       FROM stats WHERE grain = '${from}' AND day < ?1 AND metric IN (${levels}) ${where}
       GROUP BY 1, 3, 4, 5
       ON CONFLICT (guild_id, grain, day, metric, key) DO UPDATE SET value = excluded.value`,
    ).bind(before),
    env.DB.prepare(`DELETE FROM stats WHERE grain = '${from}' AND day < ?1`).bind(before),
  ];
}

/** Days into weeks after 90 days, weeks into months after 400. Months are kept until the bot leaves the server. */
function rollUpStats(env, now) {
  const dailyCutoff = dayOf(now - DAILY_DAYS * DAY);
  const weeklyCutoff = dayOf(now - WEEKLY_DAYS * DAY);
  return [
    // Only whole weeks: everything before the start of the week the cutoff falls in.
    ...rollUp(env, { from: 'd', to: 'w', bucket: weekOf('day'), before: dayOf(weekStart(dailyCutoff)) }),
    // Only whole months. Servers the bot has left aren't kept: their weeks are deleted without a monthly copy.
    ...rollUp(env, { from: 'w', to: 'm', bucket: "date(day, 'start of month')", before: `${weeklyCutoff.slice(0, 7)}-01`, where: 'AND guild_id IN (SELECT id FROM guilds)' }),
    env.DB.prepare("DELETE FROM stats WHERE grain = 'm' AND guild_id NOT IN (SELECT id FROM guilds)"),
  ];
}

/** The same week start as weekOf, in JavaScript: the Monday on or before `day`, or the 1st of its month if later. */
function weekStart(day) {
  const d = new Date(`${day}T00:00:00Z`);
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return Math.max(monday, Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const isLocal = (url) => ['localhost', '127.0.0.1'].includes(url.hostname);

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin');
  const allowed = [env.SITE_ORIGIN, ...(env.DEV_LOGIN === '1' ? ['http://localhost:8020', 'http://127.0.0.1:8020'] : [])];
  if (!origin || !allowed.includes(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

async function route(request, env, url) {
  const path = url.pathname;
  const method = request.method;

  if (path === '/') return json({ ok: true, service: 'DaemonBot control panel relay' });
  if (path === '/auth/login' && method === 'GET') return login(env, url);
  if (path === '/invite' && method === 'GET') return invite(env);
  // The bot's "Read and accept" button: the panel's terms page for that server.
  const termsLink = path.match(/^\/terms\/(\d{17,20})$/);
  if (termsLink && method === 'GET') return Response.redirect(`${env.SITE_ORIGIN}${env.SITE_PATH ?? '/'}#/g/${termsLink[1]}/terms`, 302);
  // The link in the starter rules /setup community posts: the published Privacy Policy.
  if (path === '/privacy' && method === 'GET') return Response.redirect(`${env.SITE_ORIGIN}${env.SITE_PATH ?? '/'}privacy.html`, 302);
  if (path === '/auth/callback' && method === 'GET') return callback(env, url);
  if (path === '/auth/dev' && method === 'GET') return devLogin(env, url);
  if (path === '/auth/logout' && method === 'POST') return logout(request, env);
  if (path === '/bot/sync' && method === 'POST') return botSync(request, env);

  if (path.startsWith('/api/')) {
    const session = await requireSession(request, env);
    const parts = path.split('/').filter(Boolean); // ['api', ...]

    if (path === '/api/me' && method === 'GET') return me(env, session);
    if (path === '/api/wordlist' && method === 'GET') return getWordlist(env, session);
    if (path === '/api/search' && method === 'GET') return search(env, session, url);
    if (path === '/api/owner/servers' && method === 'GET') return ownerServers(env, session);
    if (path === '/api/owner/connections' && method === 'GET') return ownerConnections(env, session, url);
    if (path === '/api/owner/stats-access' && method === 'POST') return setStatsAccess(request, env, session);
    if (parts[1] === 'commands' && parts[2] && method === 'GET') return getCommand(env, session, parts[2]);
    if (path === '/api/commands' && method === 'POST') return postCommand(request, env, session, null);

    if (parts[1] === 'guilds' && parts[2]) {
      const guildId = parts[2];
      await requireGuild(env, session, guildId);
      const sub = parts[3] ?? '';
      if (sub === '' && method === 'GET') return getGuild(env, session, guildId);
      if (sub === 'stats' && method === 'GET') return getStats(env, guildId, url);
      if (sub === 'logs' && method === 'GET') return getLogs(env, guildId, url);
      if (sub === 'connections' && method === 'GET') return getConnections(env, session, guildId, url);
      if (sub === 'commands' && method === 'POST') return postCommand(request, env, session, guildId);
    }
  }
  throw new HttpError(404, 'Not found.');
}

// ---------------------------------------------------------------------------
//   Sign-in
// ---------------------------------------------------------------------------

function randomToken(bytes = 32) {
  const buf = crypto.getRandomValues(new Uint8Array(bytes));
  return [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const redirectUri = (url) => `${url.origin}/auth/callback`;

// What the bot asks for when it's added to a server. MAINTAINING.md → "Invite the bot" lists what each is for.
const BOT_PERMISSIONS = '1460577496246';

/** Sends someone to Discord's "Add to server" page, where they pick a server they manage. */
function invite(env) {
  const params = new URLSearchParams({ client_id: env.DISCORD_CLIENT_ID, scope: 'bot applications.commands', permissions: BOT_PERMISSIONS });
  return Response.redirect(`https://discord.com/oauth2/authorize?${params}`, 302);
}

async function login(env, url) {
  const state = randomToken(16);
  await env.DB.prepare('INSERT INTO oauth_states (state, created_at) VALUES (?, ?)').bind(state, Date.now()).run();
  const params = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    response_type: 'code',
    redirect_uri: redirectUri(url),
    scope: 'identify guilds',
    state,
    prompt: 'none',
  });
  return Response.redirect(`https://discord.com/oauth2/authorize?${params}`, 302);
}

async function callback(env, url) {
  const code = url.searchParams.get('code');
  const state = url.searchParams.get('state');
  if (!code || !state) return backToSite(env, { error: 'Sign-in was cancelled.' });

  const known = await env.DB.prepare('DELETE FROM oauth_states WHERE state = ? AND created_at > ? RETURNING state')
    .bind(state, Date.now() - 10 * 60_000)
    .first();
  if (!known) return backToSite(env, { error: 'Sign-in expired. Please try again.' });

  const tokenRes = await fetch(`${DISCORD}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code,
      redirect_uri: redirectUri(url),
    }),
  });
  if (!tokenRes.ok) return backToSite(env, { error: 'Discord refused the sign-in.' });
  const { access_token: accessToken } = await tokenRes.json();
  const auth = { Authorization: `Bearer ${accessToken}` };

  const [user, guilds] = await Promise.all([
    fetch(`${DISCORD}/users/@me`, { headers: auth }).then((r) => r.json()),
    fetch(`${DISCORD}/users/@me/guilds`, { headers: auth }).then((r) => r.json()),
  ]);
  if (!user?.id || !Array.isArray(guilds)) return backToSite(env, { error: "Couldn't read your Discord account." });

  const manageable = guilds
    .filter((g) => g.owner || (BigInt(g.permissions) & (ADMINISTRATOR | MANAGE_GUILD)) !== 0n)
    .map((g) => g.id);
  const token = await createSession(env, {
    id: user.id,
    username: user.global_name || user.username,
    avatar: user.avatar ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=64` : null,
    guildIds: manageable,
  });
  return backToSite(env, { token });
}

async function createSession(env, { id, username, avatar, guildIds }) {
  const token = randomToken();
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO sessions (token_hash, user_id, username, avatar, guild_ids, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(await sha256(token), id, username, avatar, JSON.stringify(guildIds), now, now + SESSION_MS)
    .run();
  return token;
}

/** The token travels in the URL fragment, which browsers never send to a server. */
function backToSite(env, params) {
  return Response.redirect(`${env.SITE_ORIGIN}${env.SITE_PATH ?? '/'}#${new URLSearchParams(params)}`, 302);
}

/**
 * Local testing only: signs in as a made-up user who manages every server the bot
 * reports. Refused unless DEV_LOGIN=1 (set in .dev.vars, never in production) AND
 * the request is to localhost.
 */
async function devLogin(env, url) {
  if (env.DEV_LOGIN !== '1' || !isLocal(url)) throw new HttpError(404, 'Not found.');
  const { results } = await env.DB.prepare('SELECT id FROM guilds').all();
  const token = await createSession(env, {
    id: url.searchParams.get('id') || '100000000000000001',
    username: url.searchParams.get('name') || 'Local tester',
    avatar: null,
    guildIds: results.map((r) => r.id),
  });
  return Response.redirect(`${url.searchParams.get('site') || 'http://localhost:8020/'}#token=${token}`, 302);
}

async function logout(request, env) {
  const token = bearer(request);
  if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256(token)).run();
  return json({ ok: true });
}

function bearer(request) {
  const header = request.headers.get('Authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice(7).trim() : null;
}

const ownerIds = (env) => (env.OWNER_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const isOwnerId = (env, userId) => ownerIds(env).includes(userId) || env.DEV_LOGIN === '1';

async function requireSession(request, env) {
  const token = bearer(request);
  if (!token) throw new HttpError(401, 'Please sign in.');
  const row = await env.DB.prepare('SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(await sha256(token), Date.now())
    .first();
  if (!row) throw new HttpError(401, 'Your sign-in has expired. Please sign in again.');
  return {
    userId: row.user_id,
    username: row.username,
    avatar: row.avatar,
    guildIds: JSON.parse(row.guild_ids),
    isOwner: isOwnerId(env, row.user_id),
  };
}

// The `managers` list in a server's report, as JSON text (or NULL when the report has none).
const MANAGERS_SQL = "json_extract(snapshot, '$.managers') AS managers";

/**
 * Whether someone may manage a server here. Sign-in records the servers they could manage then, and a
 * sign-in lasts a week. The bot's reports say who can manage each server now (`managers`, sent when it has
 * the whole member list), so someone who has lost Manage Server since, or left, loses the server here too.
 * Without a list, sign-in decides, and the bot checks each change again before applying it.
 */
function manages(session, guildId, managers) {
  if (session.isOwner) return true;
  if (!session.guildIds.includes(guildId)) return false;
  return managers == null || JSON.parse(managers).includes(session.userId);
}

async function requireGuild(env, session, guildId) {
  const row = session.isOwner ? null : await env.DB.prepare(`SELECT ${MANAGERS_SQL} FROM guilds WHERE id = ?`).bind(guildId).first();
  if (!manages(session, guildId, row?.managers)) {
    throw new HttpError(403, 'You need Manage Server in that server to manage it here.');
  }
}

// ---------------------------------------------------------------------------
//   The panel's API
// ---------------------------------------------------------------------------

async function botStatus(env) {
  const row = await env.DB.prepare('SELECT data, updated_at FROM bot_status WHERE id = 1').first();
  if (!row) return { online: false, lastSeen: null };
  return { ...JSON.parse(row.data), online: Date.now() - row.updated_at < OFFLINE_AFTER_MS, lastSeen: row.updated_at };
}

async function me(env, session) {
  const { results } = await env.DB.prepare(
    `SELECT id, name, icon, member_count, updated_at, json_extract(snapshot, '$.settings.terms.accepted') AS terms, ${MANAGERS_SQL} FROM guilds ORDER BY name`,
  ).all();
  const allowed = await statsAccessFor(env);
  const guilds = results
    .filter((g) => manages(session, g.id, g.managers))
    // Only a server the bot reports as not having accepted is locked; older reports say nothing about it.
    .map((g) => ({ id: g.id, name: g.name, icon: g.icon, memberCount: g.member_count, statsAccess: allowed(g.id), termsAccepted: g.terms !== 0 }));
  return json({
    user: { id: session.userId, username: session.username, avatar: session.avatar, isOwner: session.isOwner },
    guilds,
    bot: await botStatus(env),
    // The changes this worker takes, so the panel can hold back buttons for ones it doesn't yet.
    commands: Object.keys(COMMANDS),
  });
}

async function getGuild(env, session, guildId) {
  const row = await env.DB.prepare('SELECT * FROM guilds WHERE id = ?').bind(guildId).first();
  if (!row) throw new HttpError(404, "The bot hasn't reported this server yet.");
  const snapshot = JSON.parse(row.snapshot);
  const { ownerId } = snapshot;
  delete snapshot.managers; // for checking access only; the panel doesn't show it
  delete snapshot.ownerId; // the same; the panel gets ownsServer instead
  const statsAccess = (await statsAccessFor(env))(guildId);
  if (!statsAccess) hideStats(snapshot);
  return json({
    ...snapshot,
    // Whether the viewer may weaken raid protection: the server's owner or one of the bot's owners. Null when the
    // bot's report predates ownerId, so the panel doesn't lock anything it can't be sure about (the bot still refuses).
    ownsServer: session.isOwner ? true : ownerId ? ownerId === session.userId : null,
    statsAccess,
    music: row.music ? JSON.parse(row.music) : null,
    updatedAt: row.updated_at,
    bot: await botStatus(env),
  });
}

async function getStats(env, guildId, url) {
  // Rows older than 90 days cover a week (grain 'w') or a month ('m') starting on `day`; see rollUpStats.
  const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 30, 1), 3650);
  const { results } = await env.DB.prepare(
    `SELECT grain, day, CAST(${DAYS_COVERED} AS INTEGER) AS length, metric, key, value FROM stats
     WHERE guild_id = ?1 AND day >= date(?2, '-1 month') AND julianday(day) + ${DAYS_COVERED} > julianday(?2) ORDER BY day`,
  )
    .bind(guildId, dayOf(Date.now() - (days - 1) * DAY))
    .all();
  return json({ days, rows: results });
}

async function getLogs(env, guildId, url) {
  // At least 1: SQLite reads a negative LIMIT as no limit at all.
  const limit = Math.min(Math.max(1, Number(url.searchParams.get('limit')) || 50), 200);
  const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const q = (url.searchParams.get('q') ?? '').trim();
  const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const { results } = await env.DB.prepare(
    `SELECT * FROM logs WHERE guild_id = ? AND id < ?
       ${q ? "AND (title LIKE ?3 ESCAPE '\\' OR description LIKE ?3 ESCAPE '\\' OR fields LIKE ?3 ESCAPE '\\' OR user LIKE ?3 ESCAPE '\\')" : ''}
     ORDER BY id DESC LIMIT ${limit}`,
  )
    .bind(guildId, before, ...(q ? [like] : []))
    .all();
  return json({
    entries: results.map((r) => ({
      id: r.id,
      at: r.at,
      title: r.title,
      color: r.color,
      user: r.user ? JSON.parse(r.user) : null,
      description: r.description,
      fields: r.fields ? JSON.parse(r.fields) : [],
    })),
  });
}

/**
 * Finds members by name or user ID in every server the viewer can see (the owner: all of them) and
 * gathers what each server has on them: activity, voice, games, connections, warnings, tickets and
 * recent log entries. A server's admins only ever get their own servers' records.
 */
async function search(env, session, url) {
  const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
  if (q.length < 2) throw new HttpError(400, 'Type at least 2 characters of a name, or a user ID.');
  const { results } = await env.DB.prepare(`SELECT id, name, icon, snapshot, ${MANAGERS_SQL} FROM guilds ORDER BY name`).all();
  const guilds = results.filter((g) => manages(session, g.id, g.managers));
  const ids = JSON.stringify(guilds.map((g) => g.id));
  const statsAllowed = await statsAccessFor(env);

  const like = `%${q.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
  const { results: logRows } = await env.DB.prepare(
    `SELECT * FROM logs WHERE guild_id IN (SELECT value FROM json_each(?)) AND user LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT 300`,
  )
    .bind(ids, like)
    .all();

  const people = new Map(); // userId -> { userId, username, servers: [] }
  for (const g of guilds) {
    const s = JSON.parse(g.snapshot);
    if (!statsAllowed(g.id)) hideStats(s);
    const found = new Map(); // userId -> name, for this server
    const consider = (userId, username) => {
      if (userId && (userId === q || username?.toLowerCase().includes(q))) found.set(userId, username);
    };
    for (const m of s.activity ?? []) consider(m.userId, m.username);
    for (const m of s.voice?.members ?? []) consider(m.userId, m.username);
    for (const m of s.gameMembers ?? []) consider(m.userId, m.username);
    for (const m of s.connections?.members ?? []) consider(m.userId, m.username);
    for (const w of s.warnings ?? []) consider(w.userId, w.username);
    const logs = logRows.filter((r) => r.guild_id === g.id).map((r) => ({ ...r, user: JSON.parse(r.user) }));
    for (const r of logs) if (r.user?.id && !found.has(r.user.id)) consider(r.user.id, r.user.tag);

    for (const [userId, username] of [...found].slice(0, 25)) {
      const groupNo = new Map((s.connections?.groups ?? []).map((grp, i) => [grp.id, i + 1]));
      const connection = s.connections?.members?.find((m) => m.userId === userId) ?? null;
      const person = people.get(userId) ?? { userId, username, servers: [] };
      person.servers.push({
        guild: { id: g.id, name: g.name, icon: g.icon },
        activity: s.activity?.find((m) => m.userId === userId) ?? null,
        voice: s.voice?.members?.find((m) => m.userId === userId) ?? null,
        games: s.gameMembers?.find((m) => m.userId === userId) ?? null,
        connection: connection && { ...connection, group: connection.groupId ? groupNo.get(connection.groupId) ?? null : null },
        warnings: s.warnings?.find((w) => w.userId === userId)?.warnings ?? [],
        tickets: (s.tickets?.list ?? []).filter((t) => t.opener === username),
        logs: logs
          .filter((r) => r.user?.id === userId)
          .slice(0, 15)
          .map((r) => ({ id: r.id, at: r.at, title: r.title, color: r.color, user: r.user, description: r.description, fields: r.fields ? JSON.parse(r.fields) : [] })),
      });
      people.set(userId, person);
    }
  }
  return json({ query: q, servers: guilds.length, people: [...people.values()].slice(0, 25) });
}

// ---------------------------------------------------------------------------
//   Connections search and the owner panel
// ---------------------------------------------------------------------------

const searchTerm = (url) => {
  const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
  if (q.length < 2) throw new HttpError(400, 'Type at least 2 characters of a name, or a user ID.');
  return q;
};

/**
 * The part of one server's connections that involves anyone matching `q` (a name or user ID): groups
 * with a matching member, pairs with one on either side, and members who match or are close to one.
 * groupNumbers keeps each group's number from the full list, so "Group 3" means the same everywhere.
 */
function filterConnections(c, q) {
  const hit = (u) => Boolean(u) && (u.userId === q || (u.username ?? '').toLowerCase().includes(q));
  const groups = c?.groups ?? [];
  return {
    groupNumbers: Object.fromEntries(groups.map((g, i) => [g.id, i + 1])),
    groups: groups.filter((g) => g.members.some(hit)),
    pairs: (c?.pairs ?? []).filter((p) => hit(p.a) || hit(p.b)),
    members: (c?.members ?? []).filter((m) => hit(m) || m.top.some(hit)),
  };
}

const hasMatches = (c) => c.groups.length + c.pairs.length + c.members.length > 0;

/** Searches one server's connections. requireGuild has already checked the viewer may see this server. */
async function getConnections(env, session, guildId, url) {
  if (!(await statsAccessFor(env))(guildId)) throw new HttpError(403, NO_STATS_ACCESS);
  const q = searchTerm(url);
  const row = await env.DB.prepare('SELECT snapshot FROM guilds WHERE id = ?').bind(guildId).first();
  if (!row) throw new HttpError(404, "The bot hasn't reported this server yet.");
  return json({ query: q, ...filterConnections(JSON.parse(row.snapshot).connections, q) });
}

function requireOwner(session) {
  if (!session.isOwner) throw new HttpError(403, "Only the bot's owner can see that.");
}

const NO_STATS_ACCESS = "This server's activity and connection data isn't available here. The bot's owner can allow it.";

/** Takes what the Activity and Connections tabs show out of a server's report. */
function hideStats(snapshot) {
  for (const key of ['activity', 'voice', 'games', 'gameMembers', 'connections']) delete snapshot[key];
}

/** Which servers' activity and connections anyone may see, the owner included: only those allowed in the Owner Panel. */
async function statsAccessFor(env) {
  const { results } = await env.DB.prepare('SELECT guild_id FROM connection_access').all();
  const allowed = new Set(results.map((r) => r.guild_id));
  return (guildId) => allowed.has(guildId);
}

/** Lets a server's admins see its activity and connection data, or stops them. Owners only. */
async function setStatsAccess(request, env, session) {
  requireOwner(session);
  const body = await request.json().catch(() => null);
  const guildId = String(body?.guildId ?? '');
  if (!/^\d{17,20}$/.test(guildId)) throw new HttpError(400, 'That is not a server ID.');
  const guild = await env.DB.prepare('SELECT name FROM guilds WHERE id = ?').bind(guildId).first();
  if (!guild) throw new HttpError(404, "The bot hasn't reported that server.");
  if (body.allowed) {
    await env.DB.prepare('INSERT INTO connection_access (guild_id, granted_by, granted_at) VALUES (?, ?, ?) ON CONFLICT (guild_id) DO NOTHING')
      .bind(guildId, session.userId, Date.now())
      .run();
  } else {
    await env.DB.prepare('DELETE FROM connection_access WHERE guild_id = ?').bind(guildId).run();
  }
  return json({ guildId, allowed: Boolean(body.allowed), message: `${guild.name}'s admins ${body.allowed ? 'can now' : 'can no longer'} see its activity and connection data.` });
}

/** Searches the connections of every server allowed in the Owner Panel. Owners only. */
async function ownerConnections(env, session, url) {
  requireOwner(session);
  const q = searchTerm(url);
  const allowed = await statsAccessFor(env);
  const { results } = await env.DB.prepare('SELECT id, name, icon, snapshot FROM guilds ORDER BY name').all();
  const searchable = results.filter((g) => allowed(g.id));
  const servers = searchable
    .map((g) => ({ guild: { id: g.id, name: g.name, icon: g.icon }, ...filterConnections(JSON.parse(g.snapshot).connections, q) }))
    .filter(hasMatches);
  return json({ query: q, searched: searchable.length, servers });
}

/** Every server the bot is in, with how much of each kind of data is kept for it. Owners only. */
async function ownerServers(env, session) {
  requireOwner(session);
  const [{ results: guilds }, { results: statCounts }, { results: access }] = await Promise.all([
    env.DB.prepare('SELECT id, name, icon, member_count, updated_at, snapshot FROM guilds ORDER BY name').all(),
    env.DB.prepare(`SELECT guild_id, CAST(sum(${DAYS_COVERED}) AS INTEGER) AS days FROM (SELECT DISTINCT guild_id, grain, day FROM stats) GROUP BY guild_id`).all(),
    env.DB.prepare('SELECT guild_id, granted_at FROM connection_access').all(),
  ]);
  const statsBy = new Map(statCounts.map((r) => [r.guild_id, r.days]));
  const accessBy = new Map(access.map((r) => [r.guild_id, r.granted_at]));
  return json({
    servers: guilds.map((g) => {
      const s = JSON.parse(g.snapshot);
      return {
        id: g.id,
        name: g.name,
        icon: g.icon,
        memberCount: g.member_count,
        updatedAt: g.updated_at,
        settings: s.settings ?? {},
        counts: {
          activity: s.activity?.length ?? 0,
          voice: s.voice?.members?.length ?? 0,
          games: s.gameMembers?.length ?? 0,
          pairs: s.connections?.pairs?.length ?? 0,
          groups: s.connections?.groups?.length ?? 0,
          statDays: statsBy.get(g.id) ?? 0,
        },
        statsAccess: accessBy.has(g.id),
        statsAccessSince: accessBy.get(g.id) ?? null,
      };
    }),
  });
}

async function getWordlist(env, session) {
  if (!session.isOwner) throw new HttpError(403, "Only the bot's owner can see the word list.");
  const row = await env.DB.prepare('SELECT text, updated_at FROM wordlist WHERE id = 1').first();
  return json({ text: row?.text ?? null, updatedAt: row?.updated_at ?? null });
}

async function postCommand(request, env, session, guildId) {
  const body = await request.json().catch(() => null);
  const type = body?.type;
  // Own keys only: "constructor", "toString" or "__proto__" must not pass as a change.
  const scope = Object.hasOwn(COMMANDS, type) ? COMMANDS[type] : null;
  if (!scope) throw new HttpError(400, `Unknown change "${type}".`);
  if (scope === 'owner' && !session.isOwner) throw new HttpError(403, "Only the bot's owner can do that.");
  if (scope === 'guild' && !guildId) throw new HttpError(400, 'That change needs a server.');
  if (type === 'settings.update' && !session.isOwner && TRACKERS.some((key) => key in (body.payload ?? {}))) {
    throw new HttpError(403, "To turn statistics off for this server, email the bot's operator (Privacy Policy, section 7).");
  }
  const payload = JSON.stringify(body.payload ?? {});
  const withFile = Object.hasOwn(LARGE_PAYLOADS, type);
  // Bytes, not characters: D1's limit is in bytes, and accented or emoji names take more than one.
  if (new TextEncoder().encode(payload).length > (withFile ? LARGE_PAYLOADS[type] : 100_000)) throw new HttpError(413, 'That is too large.');

  // Every server shares one queue, which the bot takes oldest first, and anyone can manage a server of their
  // own. So one person (other than an owner) may have only a few changes waiting, and only one file: otherwise
  // they could fill the database (500 MB) with imports and hold up every server's changes. The check and the
  // insert are one statement, so requests sent at the same moment can't all slip past it.
  const row = await env.DB.prepare(
    `INSERT INTO commands (guild_id, type, payload, user_id, username, created_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6
     WHERE ?7 OR (SELECT COUNT(*) < ?8 AND (NOT ?9 OR COALESCE(SUM(type IN (${FILE_TYPES_SQL})), 0) = 0)
                  FROM commands WHERE status IN ('pending', 'sent') AND user_id = ?4)
     RETURNING id`,
  )
    .bind(guildId, type, payload, session.userId, session.username, Date.now(), session.isOwner ? 1 : 0, MAX_WAITING, withFile ? 1 : 0)
    .first();
  if (!row) throw new HttpError(429, 'Your earlier changes are still waiting for the bot. Try again once they have been applied.');
  return json({ id: row.id, status: 'pending' }, 202);
}

async function getCommand(env, session, id) {
  const row = await env.DB.prepare(
    `SELECT c.id, c.guild_id, c.type, c.status, c.result, json_extract(g.snapshot, '$.managers') AS managers
     FROM commands c LEFT JOIN guilds g ON g.id = c.guild_id WHERE c.id = ?`,
  )
    .bind(Number(id))
    .first();
  if (!row || (row.guild_id ? !manages(session, row.guild_id, row.managers) : !session.isOwner)) {
    throw new HttpError(404, 'Not found.');
  }
  return json({ id: row.id, type: row.type, status: row.status, result: row.result ? JSON.parse(row.result) : null });
}

// ---------------------------------------------------------------------------
//   The bot's heartbeat
// ---------------------------------------------------------------------------

/** Compares without leaking how much of the secret matched. */
function sameSecret(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function botSync(request, env) {
  if (!env.BOT_SECRET || !sameSecret(bearer(request), env.BOT_SECRET)) throw new HttpError(401, 'Bad bot secret.');
  const body = await request.json();
  const now = Date.now();
  const writes = [];

  if (body.status) {
    writes.push(
      env.DB.prepare('INSERT INTO bot_status (id, data, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at').bind(
        JSON.stringify(body.status),
        now,
      ),
    );
  }

  // Servers the bot has left disappear from the panel.
  if (Array.isArray(body.guildIds)) {
    writes.push(env.DB.prepare('DELETE FROM guilds WHERE id NOT IN (SELECT value FROM json_each(?))').bind(JSON.stringify(body.guildIds)));
  }

  for (const g of body.snapshots ?? []) {
    writes.push(
      env.DB.prepare(
        `INSERT INTO guilds (id, name, icon, member_count, snapshot, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, icon = excluded.icon, member_count = excluded.member_count,
           snapshot = excluded.snapshot, updated_at = excluded.updated_at`,
      ).bind(g.id, g.name, g.icon ?? null, g.memberCount ?? null, JSON.stringify(g), now),
    );
  }

  for (const [guildId, music] of Object.entries(body.music ?? {})) {
    writes.push(env.DB.prepare('UPDATE guilds SET music = ? WHERE id = ?').bind(music ? JSON.stringify({ ...music, at: now }) : null, guildId));
  }

  for (const s of body.stats ?? []) {
    writes.push(
      env.DB.prepare(
        `INSERT INTO stats (guild_id, grain, day, metric, key, value) VALUES (?1, 'd', ?2, ?3, ?4, ?5)
         ON CONFLICT(guild_id, grain, day, metric, key) DO UPDATE SET value =
           CASE ?6 WHEN 'max' THEN max(value, excluded.value) WHEN 'set' THEN excluded.value ELSE value + excluded.value END`,
      ).bind(s.guildId, s.day, s.metric, s.key ?? '', s.value, s.op ?? 'add'),
    );
  }

  for (const l of body.logs ?? []) {
    writes.push(
      env.DB.prepare('INSERT INTO logs (guild_id, at, title, color, user, description, fields) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(
        l.guildId,
        l.at ?? now,
        String(l.title).slice(0, 256),
        l.color ?? null,
        l.user ? JSON.stringify(l.user) : null,
        l.description ?? null,
        l.fields?.length ? JSON.stringify(l.fields) : null,
      ),
    );
  }

  if (typeof body.wordlist === 'string') {
    writes.push(
      env.DB.prepare('INSERT INTO wordlist (id, text, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at').bind(
        body.wordlist,
        now,
      ),
    );
  }

  // A file sent with a change (a level import's spreadsheet) isn't kept once the bot has read it.
  for (const r of body.results ?? []) {
    writes.push(
      env.DB.prepare(`UPDATE commands SET status = ?, result = ?, done_at = ?, payload = CASE WHEN type IN (${FILE_TYPES_SQL}) THEN '{}' ELSE payload END WHERE id = ?`).bind(
        r.ok ? 'done' : 'failed',
        JSON.stringify({ message: r.message ?? null }),
        now,
        r.id,
      ),
    );
  }

  // D1 batches are transactions; keep each one a reasonable size.
  for (let i = 0; i < writes.length; i += 50) await env.DB.batch(writes.slice(i, i + 50));

  // Hand over waiting changes. One the bot was sent but never answered (it restarted) is sent again.
  const { results } = await env.DB.prepare(
    `UPDATE commands SET status = 'sent', sent_at = ?1
     WHERE id IN (SELECT id FROM commands WHERE status = 'pending' OR (status = 'sent' AND sent_at < ?2) ORDER BY id LIMIT 25)
     RETURNING id, guild_id, type, payload, user_id, username`,
  )
    .bind(now, now - RESEND_AFTER_MS)
    .all();

  return json({
    commands: results
      .sort((a, b) => a.id - b.id)
      // owner: may manage any server, so the bot doesn't check their permissions in it.
      .map((c) => ({ id: c.id, guildId: c.guild_id, type: c.type, payload: JSON.parse(c.payload), user: { id: c.user_id, username: c.username, owner: isOwnerId(env, c.user_id) } })),
  });
}

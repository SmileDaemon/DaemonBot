#!/usr/bin/env node
/**
 * Stop hook: every DaemonBot conversation that finishes a round of work hands
 * housekeeping to the housekeeping session, the way the media streamer's
 * tools/housekeeping_hook.js does.
 *
 * Registered in .claude/settings.local.json (this PC only). The sessions it
 * routes to are in .claude/housekeeping/sessions.json, also kept out of git:
 *
 *     { "housekeeping": { "title": "routine_Housekeeping", "id": "local_..." },
 *       "main": { "title": "project_Main", "id": "local_...", "self": ["<id>", ...] },
 *                               // the user's front-facing session: decisions and relays go to it;
 *                               // its own transcript ids are never redirected
 *       "terms": null,          // a session that keeps TERMS.md / PRIVACY.md, if there is one
 *       "quietShell": ["routine_Security"], // titles whose shell commands write only their own state
 *                               // (.claude/housekeeping/): their edits, commits, pushes and deploys still count
 *       "self": ["<id>", ...] } // the housekeeping session's own transcript ids: never asked
 *
 * Without that file the hook does nothing, so a fresh clone is unaffected.
 *
 * A round is one turn of one conversation: from the user's last message to this
 * stop. The hook reads it from the conversation's own transcript, so each
 * conversation is judged only by what it did, never by what another session
 * changed meanwhile:
 *   - files it wrote in the project (Edit / Write / MultiEdit / NotebookEdit)
 *   - commits, pushes and deploys it ran (git commit / push, npm run deploy,
 *     wrangler deploy, ssh / scp to the VM)
 *   - shell commands that look like they change files, reported with the project
 *     files that changed since this conversation's previous stop
 * A round that did none of these (questions, reading, planning) sends nothing.
 * Changes under .claude/housekeeping/ (the sweep's own state) never count. If the
 * transcript cannot be read, it falls back to the project files changed since
 * this conversation's previous stop.
 *
 * On a round with changes the hook blocks the stop once and tells the
 * conversation to message the housekeeping session instead of tidying up
 * itself. Every request is also appended to .claude/housekeeping/requests.jsonl
 * (with the session's title and the files it wrote, so the sweep can spot two
 * sessions changing the same file), so one whose message never arrived is not
 * lost; `npm run housekeeping -- --pending` lists them and marks them done.
 *
 * Decisions: a project session (any title not starting with routine_) whose
 * reply ends with a question for the user is told to send it to project_Main
 * (sessions.json → main; housekeeping if there is none) as "Decision needed: ...";
 * project_Main asks the user and sends the answer back. Registered as a PreToolUse
 * hook on AskUserQuestion too, it turns a project session's direct question into
 * the same message. project_Main itself (matched by its transcript ids) asks the
 * user directly, and routines run on their own: neither is stopped for this. Both
 * kinds are logged in .claude/housekeeping/decisions.jsonl.
 *
 * Node stdlib only; never fails a stop: any error exits 0 silently.
 */
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const STATE_DIR = join(ROOT, '.claude', 'housekeeping');
const STATE = join(STATE_DIR, 'hook_state.json');
const REQUESTS = join(STATE_DIR, 'requests.jsonl');
const SESSIONS = join(STATE_DIR, 'sessions.json');
const DECISIONS = join(STATE_DIR, 'decisions.jsonl');
const SKIP_DIRS = new Set(['node_modules', '.git', 'data', '.wrangler', 'logs', 'worktrees']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
const DAY = 24 * 60 * 60 * 1000;

// Files that change what the bot, the worker or the panel does: a round that
// touches them is asked whether TERMS.md / PRIVACY.md need a look.
const POLICY = /^(src\/|worker\/(src|migrations)\/|worker\/wrangler\.toml$|panel\/(?!terms\.html$|privacy\.html$)|\.env\.example$)/;

// Commits, pushes and deploys, at the start of a command (or after ; && || |),
// not the words inside quoted text or a heredoc.
const AT_START = String.raw`(?:^|[;&|(]\s*)`;
const ACTIONS = [
  ['a commit', new RegExp(AT_START + String.raw`git\s+(?:-[cC]\s+\S+\s+)*commit\b`, 'm'), true],
  ['a push', new RegExp(AT_START + String.raw`git\s+(?:-[cC]\s+\S+\s+)*push\b`, 'm'), true],
  // npm run deploy (commands), the worker's deploy, and the bot-deploy / panel workflows started by hand
  ['a deploy', new RegExp(AT_START + String.raw`(?:npm(?:\.cmd)?\s+(?:--prefix\s+\S+\s+)?run\s+deploy|(?:npx\s+)?wrangler\s+(?:deploy|secret\s+put|d1\s+migrations\s+apply|d1\s+execute\b[^;&|]*--remote)|gh\s+workflow\s+run)\b`, 'm'), true],
  // The VM is reached only for this bot, so any ssh / scp counts wherever it runs from.
  ['a command on the VM', new RegExp(AT_START + String.raw`(?:ssh|scp|rsync)\s`, 'm'), false],
];
// A tool result that means the call never ran (denied by a permission check, a hook or the user).
const REFUSED = /permission .*denied|was denied|denied by|doesn't want to proceed|haven't granted|was blocked|rejected/i;
const bare = (cmd) => cmd
  .replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?^\s*\1\s*$/gm, ' ')
  .replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, '""');
// Inline code that writes files (node -e "...", a heredoc script): matched in the raw command, quotes and all.
const WRITE_CODE = /writeFile|appendFile|rmSync|unlinkSync|renameSync|copyFile|\.write\(|os\.remove|shutil\./;
const MUTATING = new RegExp([
  String.raw`\b(rm|mv|cp|del|rmdir|mkdir|touch|Remove-Item|Move-Item|Copy-Item|Rename-Item|New-Item|Set-Content|Add-Content|Out-File)\b`,
  String.raw`\bsed\s+-i`,
  // a redirect into a file; not 2>&1, an arrow (=>, ->), or output thrown away (> /dev/null, *> $null, > NUL)
  String.raw`(?<![2&*=-])>{1,2}\s*(?!&|\$null\b|/dev/null\b|NUL\b)[^\s]`,
  String.raw`\bnpm\s+(i|ci|install|uninstall|update)\b`,
  String.raw`\bnpm\s+run\s+legal\b`,
  String.raw`\bgit\s+(pull|merge|rebase|checkout|switch|restore|reset|stash|apply|cherry-pick|revert|rm|mv)\b`,
  WRITE_CODE.source,
].join('|'));
// Whether a command writes: commands and redirects outside quotes (a `>` inside node -e "..." is a
// comparison), or inline code that writes.
const writes = (cmd) => MUTATING.test(bare(cmd)) || WRITE_CODE.test(cmd);

const stat = (p) => { try { return statSync(p); } catch { return null; } };
const norm = (p) => resolve(p).toLowerCase();
const inProject = (p) => norm(p).startsWith(norm(ROOT) + sep) && !norm(p).startsWith(norm(STATE_DIR));
const rel = (p) => relative(ROOT, p).replaceAll('\\', '/');
const list = (xs, n = 6) => xs.slice(0, n).join(', ') + (xs.length > n ? ` and ${xs.length - n} more` : '');

// Does a shell command reach into the project? It does if any path it names is
// inside the project. Relative paths count from the folder it runs in: the
// project, unless the command cd's somewhere outside it (a sed on a memory file
// in ~/.claude does not). A command naming no paths at all counts.
const toAbs = (s) => (/^\/[a-zA-Z](\/|$)/.test(s) ? `${s[1]}:${s.slice(2)}` : s); // Git Bash /f/... -> f:/...
const isAbs = (s) => /^[a-zA-Z]:[\\/]/.test(s);
const isOutsideVar = (s) => /^(~|\$HOME|\$env:|%[A-Z]+%|\$\{?[A-Z_]+\}?([\\/]|$))/i.test(s); // home, env or temp paths
const inside = (s) => norm(s).startsWith(norm(ROOT));
// The routines' own state (.claude/housekeeping/): writes there are not project changes.
const inState = (abs) => norm(abs).startsWith(norm(STATE_DIR));
// 'project' or 'outside' for a cd target or git -C path; null when it can't be told (a relative path).
const placeOf = (d) => {
  const p = toAbs(d.replace(/^["']|["']$/g, ''));
  return isAbs(p) ? (inside(p) ? 'project' : 'outside') : isOutsideVar(p) ? 'outside' : null;
};

// A command's statements, split at newlines, ; | & outside quotes (heredoc bodies dropped).
function statements(cmd) {
  const src = cmd.replace(/<<-?\s*['"]?(\w+)['"]?[\s\S]*?^\s*\1\s*$/gm, ' ');
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      cur += ch;
      if (ch === quote && src[i - 1] !== '\\') quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if ('\n;|&'.includes(ch)) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// Commits, pushes and deploys a command runs, following its cd's statement by
// statement: a commit in a scratch clone it cd'd into is not this project's.
// `wrangler d1 execute --command "<sql>"` that only reads (SELECT, PRAGMA, EXPLAIN). A --file is never assumed to.
function readOnlySql(st) {
  const sql = st.match(/--command[=\s]+(?:"((?:\\.|[^"\\])*)"|'([^']*)')/);
  const text = sql ? sql[1] ?? sql[2] : '';
  return Boolean(text) && /^\s*(?:SELECT|PRAGMA|EXPLAIN|WITH)\b/i.test(text)
    && !/\b(?:INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|VACUUM|ATTACH)\b/i.test(text);
}

function actionsIn(cmd) {
  const found = new Set();
  let base = 'project';
  for (const st of statements(cmd)) {
    const cd = st.match(/^(?:cd|Set-Location|pushd)\s+("[^"]*"|'[^']*'|\S+)/i);
    if (cd) {
      base = placeOf(cd[1]) ?? base;
      continue;
    }
    const gitC = st.match(/^git\s+-C\s+("[^"]*"|'[^']*'|\S+)/);
    const here = gitC ? placeOf(gitC[1]) ?? base : base;
    const plain = bare(st);
    if (/^git\b.*\s(?:--dry-run|-n)(?=\s|$)/.test(plain) && /\b(?:commit|push)\b/.test(plain)) continue; // a rehearsal, nothing sent
    if (/\bd1\s+execute\b/.test(plain) && readOnlySql(st)) continue; // a query, nothing changed
    for (const [label, re, local] of ACTIONS) if (re.test(plain) && (!local || here !== 'outside')) found.add(label);
  }
  return found;
}

// Statements that only read (a search, a listing, a log): the paths they name are not written.
const READ_ONLY = /^\s*(?:grep|rg|cat|head|tail|ls|dir|wc|echo|printf|sed|awk|sort|uniq|cut|stat|test|node\s+--check|git\s+(?:status|log|diff|show|rev-parse|ls-files|grep|blame)|Get-Content|Select-String|Get-ChildItem|Test-Path)\b/i;
const CD = /(?:^|[;&|]\s*)(?:cd|Set-Location|pushd)\s+("[^"]*"|'[^']*'|\S+)/g;
// A bare file name (no folder) by its extension; code in a command (io.open, fs.write, ''.join) is not a file.
const FILE_EXT = /\.(?:[cm]?js|jsx?|tsx?|json|jsonl|md|html?|css|toml|ya?ml|txt|sql|env|example|log|patch|diff|sh|ps1|py|lock|csv|jar|gitignore)$/i;
// A statement that only changes directory, and a heredoc's body (m[2]).
const CD_ONLY = /^\s*(?:cd|Set-Location|pushd)\s+("[^"]*"|'[^']*'|\S+)\s*$/i;
const HEREDOC = /<<-?\s*['"]?(\w+)['"]?[^\n]*\n([\s\S]*?)^\s*\1\s*$/gm;
// A redirect into a file and its target (not 2>&1, an arrow, or output thrown away), as in MUTATING.
const REDIRECT_TO = /(?<![2&*=-])>{1,2}\s*(?!&|\$null\b|\/dev\/null\b|NUL\b)("[^"]*"|'[^']*'|[^\s;|&]+)/g;

// The parts of a command that can write: the statements that write (not a cd, nor the statements around them
// that read, ran or matched; for a read redirected into a file, only the redirect's target), and heredoc
// scripts that write. Output thrown away (2>/dev/null, > NUL, *> $null, 2>&1) names no file.
function writingParts(cmd) {
  const parts = [];
  for (const st of statements(cmd)) {
    if (CD_ONLY.test(st) || !writes(st)) continue;
    // A read whose output is redirected (git diff a b > x.patch) writes only the redirect's target.
    if (READ_ONLY.test(st) && !writes(st.replace(REDIRECT_TO, ' '))) parts.push([...st.matchAll(REDIRECT_TO)].map((m) => m[1]).join(' '));
    else parts.push(st);
  }
  for (const m of cmd.matchAll(HEREDOC)) if (WRITE_CODE.test(m[2])) parts.push(m[2]);
  return parts.join(' ; ').replace(/[\d*]?>{1,2}\s*(?:\/dev\/null|NUL|\$null)(?![\w/])|[\d*]?>&\d/gi, ' ');
}

function touchesProject(cmd) {
  let base = 'project';
  for (const m of cmd.matchAll(CD)) {
    const to = toAbs(m[1].replace(/^["']|["']$/g, ''));
    const abs = isAbs(to) ? to : base === 'project' ? join(ROOT, to) : '';
    base = abs && inside(abs) && inState(abs) ? 'state' : placeOf(m[1]) ?? base;
  }
  // Only the paths a command could write count (where it changed directory to is `base`).
  const body = writingParts(cmd);
  const tokens = [
    ...[...body.matchAll(/"([^"]*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2]),
    ...body.replace(/"[^"]*"|'[^']*'/g, ' ').split(/[\s;|&<>()=]+/),
  ].map((s) => toAbs((s || '').trim())).filter(Boolean);
  let pathLike = 0;
  for (const s of tokens) {
    if (isAbs(s)) {
      pathLike++;
      if (inside(s) && !inState(s)) return true;
    } else if (isOutsideVar(s)) pathLike++;
    else if (/^[sy]([/|#,@]).*\1.*\1[a-z0-9]*$/i.test(s)) continue; // a sed s/old/new/ expression
    else if ((/[\\/]/.test(s) || FILE_EXT.test(s)) && !/^-/.test(s)) {
      pathLike++;
      if (base === 'project' && !inState(join(ROOT, s))) return true;
    }
  }
  return pathLike === 0 && base === 'project';
}

// The project's files (outside node_modules, data, .git ...), as size:mtime, to
// spot what shell commands changed.
function fingerprint(dir = ROOT, out = {}) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const f = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && norm(f) !== norm(STATE_DIR)) fingerprint(f, out);
    } else {
      const s = stat(f);
      if (s) out[rel(f)] = `${s.size}:${Math.round(s.mtimeMs)}`;
    }
  }
  return out;
}
const diff = (a = {}, b = {}) => Object.keys({ ...a, ...b }).filter((k) => a[k] !== b[k]).sort();

// What this conversation did in the round that is ending, read from its
// transcript. `seen` is how many lines the previous stop read: a round never
// reaches back past it, so a turn started by a message from another session
// does not report the previous round again.
function readRound(transcript, seen = 0) {
  const lines = readFileSync(transcript, 'utf8').split('\n').filter(Boolean);
  if (seen > lines.length) seen = 0; // the transcript was rewritten (compacted)
  const entries = [];
  for (let i = lines.length - 1; i >= seen; i--) {
    let j;
    try { j = JSON.parse(lines[i]); } catch { continue; }
    const c = j.message?.content;
    const isPrompt = j.type === 'user' && !j.isMeta && (typeof c === 'string'
      || (Array.isArray(c) && c.some((x) => x.type === 'text') && !c.some((x) => x.type === 'tool_result')));
    if (isPrompt) break;
    entries.unshift(j); // oldest first, so actions are listed in the order they ran
  }
  // Tool calls that never ran: a permission check or the user refused them.
  const refused = new Set();
  for (const j of entries) {
    if (j.type !== 'user' || !Array.isArray(j.message?.content)) continue;
    for (const r of j.message.content) {
      const text = typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? '');
      if (r.type === 'tool_result' && r.is_error && REFUSED.test(text)) refused.add(r.tool_use_id);
    }
  }
  const files = new Set();
  const actions = new Set();
  const shell = [];
  const written = []; // the writing parts of shell commands, to tell which changed files they name
  let lastText = '';
  for (const j of entries) {
    if (j.type !== 'assistant' || !Array.isArray(j.message?.content)) continue;
    for (const u of j.message.content) {
      if (u.type === 'text' && u.text.trim()) lastText = u.text;
      if (u.type !== 'tool_use' || refused.has(u.id)) continue;
      const fp = u.input?.file_path || u.input?.notebook_path;
      if (WRITE_TOOLS.has(u.name) && fp && inProject(fp)) files.add(rel(resolve(fp)));
      if (SHELL_TOOLS.has(u.name) && typeof u.input?.command === 'string') {
        const cmd = u.input.command;
        for (const label of actionsIn(cmd)) actions.add(label);
        if (writes(cmd) && touchesProject(cmd)) {
          shell.push(cmd.split('\n')[0].slice(0, 80));
          written.push(writingParts(cmd));
        }
      }
    }
  }
  return { files: [...files].sort(), actions: [...actions], shell, written: written.join('\n'), lines: lines.length, question: endingQuestion(lastText) };
}

// The question a reply ends with, if its last line (outside code blocks) asks one.
function endingQuestion(text) {
  const prose = text.replace(/```[\s\S]*?```/g, '').trim();
  const last = prose.split('\n').map((l) => l.trim()).filter(Boolean).pop() || '';
  return /\?[\s*_)"'`]*$/.test(last) ? prose.split(/\n\s*\n/).pop().replace(/\s+/g, ' ').slice(0, 600) : '';
}

// The session's title, from the last title entry in its transcript ("" if none).
function titleOf(transcript) {
  try {
    const m = [...readFileSync(transcript, 'utf8').matchAll(/"type":"custom-title","customTitle":"((?:\\.|[^"\\])*)"/g)].pop();
    return m ? JSON.parse(`"${m[1]}"`) : '';
  } catch {
    return '';
  }
}
// Routines (routine_*) run on their own and make their own calls; project sessions send decisions to housekeeping.
const isRoutine = (title) => /^routine_/i.test(title);

// `to` is where decisions go: project_Main, the user's front-facing session (housekeeping if there is none).
const DECISION_HOW = (to) => [
  `Decisions in this project go to '${to.title}' (to: "${to.id}"), which puts them to the user and sends you the`,
  'answer, so sessions never settle the same thing differently or override each other. Send it one message whose first',
  "line is 'Decision needed: <the question in one line>', then: the options, your recommendation, and what you are",
  'holding until it is answered. Then hold that part of the work (carry on with anything it does not block) until',
  `${to.title} sends you the answer.`,
];


// PreToolUse on AskUserQuestion: a project session asks the user through project_Main instead.
function onAsk(payload, to, title) {
  if (payload.tool_name !== 'AskUserQuestion' || isRoutine(title)) return;
  const questions = (payload.tool_input?.questions || []).map((q) => q.question).filter(Boolean);
  appendFileSync(DECISIONS, `${JSON.stringify({ at: new Date().toLocaleString(), ts: Date.now(), session: payload.session_id || '', title, question: questions.join(' / ').slice(0, 600), via: 'AskUserQuestion' })}\n`);
  const reason = ['Project sessions do not ask the user directly.', ...DECISION_HOW(to),
    "If SendMessage is unavailable or there is no such session, ask in your reply instead and say why."].join(' ');
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }));
}

function main() {
  let sessions;
  try { sessions = JSON.parse(readFileSync(SESSIONS, 'utf8')); } catch { return; }
  const hk = sessions?.housekeeping;
  const terms = sessions?.terms;
  if (!hk?.id) return;
  hk.title ||= 'routine_Housekeeping';
  // project_Main: decisions and relays between sessions go to it
  const main = sessions?.main?.id ? { title: 'project_Main', ...sessions.main } : null;
  const to = main || hk;

  let payload = {};
  try { payload = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { /* no payload */ }
  if (!norm(payload.cwd || process.cwd()).startsWith(norm(ROOT))) return;
  const session = payload.session_id || '';
  if (session && (sessions.self || []).includes(session)) return;
  // project_Main asks the user itself and passes relays on itself: never redirected
  const isMain = !!(main && session && (main.self || []).includes(session));
  mkdirSync(STATE_DIR, { recursive: true });
  const title = payload.transcript_path ? titleOf(payload.transcript_path) : '';
  if (payload.hook_event_name === 'PreToolUse') return isMain ? undefined : onAsk(payload, to, title);
  if (payload.stop_hook_active) return; // already blocked once this round

  let state = {};
  try { state = JSON.parse(readFileSync(STATE, 'utf8')); } catch { /* first run */ }
  state.sessions ||= {};
  const now = fingerprint();
  const prev = state.sessions[session] || {};
  const before = prev.files;
  let round = null;
  try { if (payload.transcript_path) round = readRound(payload.transcript_path, prev.lines || 0); } catch { round = null; }
  state.sessions[session] = { files: now, seen: Date.now(), lines: round ? round.lines : 0 };
  for (const [id, s] of Object.entries(state.sessions)) if (Date.now() - (s.seen || 0) > 30 * DAY) delete state.sessions[id];
  writeFileSync(STATE, JSON.stringify(state));

  const changes = [];
  let touched = [];
  let named = [];
  if (round) {
    if (round.actions.length) changes.push(`ran ${round.actions.join(', ')}`);
    if (round.files.length) changes.push(`edited ${list(round.files)}`);
    // a shell command counts only if project files actually changed (a write to ~/.claude memory does not)
    // sessions.json -> quietShell: routines whose shell commands write only their own state (routine_Security's
    // review copies and findings under .claude/housekeeping/). Their edits, commits, pushes and deploys still count.
    const quiet = (sessions.quietShell || []).includes(title);
    const moved = round.shell.length && !quiet && before ? diff(before, now).filter((f) => !round.files.includes(f)) : [];
    if (moved.length) {
      changes.push(`ran shell commands that change files (${list(round.shell, 2)}); project files changed since this `
        + `conversation's previous stop: ${list(moved)} (some may be another session's)`);
    }
    touched = [...round.files, ...moved];
    // changed files its own shell commands name (a script that edits src/x.js names it) are its own too
    const slashes = (p) => [p, p.replaceAll('/', '\\')];
    named = moved.filter((f) => slashes(f).some((p) => round.written.includes(p)));
  } else if (before) {
    const moved = diff(before, now);
    if (moved.length) {
      changes.push(`project files changed since this conversation's previous stop (transcript unreadable, so some `
        + `may be another session's): ${list(moved)}`);
    }
    touched = moved;
  }
  const question = round && !isRoutine(title) && !isMain ? round.question : '';
  if (!changes.length && !question) return;
  // The terms session is the one that does the policy check: it is never told to ask itself for one.
  const isTerms = !!(terms?.title && title === terms.title);
  const policy = isTerms ? [] : touched.filter((f) => POLICY.test(f));
  const stamp = { at: new Date().toLocaleString(), ts: Date.now(), session, title };
  // `files`: only what this conversation itself wrote, for the sweep's overlap check: its edits, and changed files
  // its shell commands name. Other files that changed while its shell commands ran may be another session's, so
  // they stay in `changes` as a hint.
  const files = round ? [...new Set([...round.files, ...named])].sort() : [];
  if (changes.length) appendFileSync(REQUESTS, `${JSON.stringify({ ...stamp, changes, files, policy })}\n`);
  if (question) appendFileSync(DECISIONS, `${JSON.stringify({ ...stamp, question, via: 'reply' })}\n`);

  const tos = terms?.id ? terms.title || 'the terms session' : hk.title;
  const request = !changes.length ? [] : [
    `This round of the conversation changed ${ROOT}: ${changes.join('; ')}.`,
    `Housekeeping for this project runs in the '${hk.title}' session, not here.`,
    `Use SendMessage to tell it (to: "${hk.id}", its session id; don't send by name, since other projects have`,
    `housekeeping sessions with the same title), in one message: the first line 'Housekeeping request: ${ROOT}', then`,
    'what this round changed (the files, and any commit, push or deploy), and one or two lines on what the round did',
    'and anything housekeeping should look at.',
    ...(policy.length ? [
      `This round changed the bot, the worker or the panel (${list(policy, 4)}), so add a line`,
      "'Terms/privacy: check needed' if it changes what the bot does, its commands or settings, or what it stores,",
      "or 'Terms/privacy: not needed' if not.",
      ...(terms?.id ? [
        `If it is needed, also send '${tos}' (to: "${terms.id}") one message:`,
        "'Check the terms and privacy policy: <your session title> just finished <one line on what changed>'.",
      ] : []),
      `Don't edit TERMS.md or PRIVACY.md yourself; ${tos} sees to them.`,
    ] : []),
    ...(isRoutine(title) || isMain ? [] : [
      'If another session needs to know or do something (a handoff, a heads-up), do not message it yourself:',
      ...(main ? [
        `send '${main.title}' (to: "${main.id}") a message whose first line is "Handoff to <session>: ...", and it`,
        'passes it on.',
      ] : [`add a section "Handoff to <session>: ..." to the request, and ${hk.title} passes it on.`]),
      `Standing routes stay direct: the terms check to ${tos}, panel contracts from project_Functions to`,
      'project_Control_Panel, and jobs sent by id to the handoff sessions.',
    ]),
    'Running `npm run sweep` to check your own change is fine, but leave the housekeeping report and any `--clean` to it.',
  ];
  const decision = !question ? [] : [
    'Your reply ends with a question for the user.', ...DECISION_HOW(to),
    ...(changes.length ? [to === hk
      ? 'Put it in the same message as the housekeeping request, as its own section.'
      : 'That is a separate message from the housekeeping request.'] : []),
    `End your turn saying the decision is with ${to.title}. If it is not really a decision for the user`,
    '(a question you can settle yourself, or a rhetorical one), skip this and finish your turn.',
  ];
  const reason = [...request, ...decision,
    'If SendMessage is unavailable or there is no such session, say so in one line (it is queued in',
    '.claude/housekeeping/). Then finish your turn as you would have.'].join(' ');
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
}

try { main(); } catch { /* never fail a stop */ }
process.exit(0);

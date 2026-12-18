#!/usr/bin/env node
/**
 * Security watch: which changes has the security review not looked at yet? Used by
 * the routine_Security session (see MAINTAINING.md → Security review), the way the
 * media streamer's tools/security_watch.js is. Never changes the project's code.
 *
 *     node scripts/security_watch.js check            what is unreviewed: IDLE, BUSY, or the files and open findings
 *     node scripts/security_watch.js take <file>...   freeze those files for review; writes review/changes.diff
 *     node scripts/security_watch.js done             the frozen files are reviewed (they become the baseline)
 *     node scripts/security_watch.js cancel           drop the review; its files stay unreviewed
 *     node scripts/security_watch.js gate             for the pre-push hook: fails while a finding is open
 *     node scripts/security_watch.js seed [file]...   first-time setup: baseline = now, except the named files
 *     node scripts/security_watch.js seed --none      first-time setup: nothing is reviewed yet
 *
 * Reviews cover uncommitted work too, so a copy of the last-reviewed version of each
 * file is kept in .claude/housekeeping/security/baseline/ (git-ignored: the repository
 * is public, and findings describe flaws). `done` promotes the frozen copy, not the
 * live file, so an edit made during a review shows up in the next check. Files git
 * ignores (.env, data/, worker/.dev.vars, generated pages) are never copied or compared.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIR = join(ROOT, '.claude', 'housekeeping', 'security');
const BASE = join(DIR, 'baseline'), REVIEW = join(DIR, 'review'), FROZEN = join(REVIEW, 'after');
const TAKEN = join(REVIEW, 'taken.json'), FINDINGS = join(DIR, 'findings.json'), INITIAL = join(DIR, 'initial.json');
const STALE_REVIEW = 2 * 3600e3; // a review older than this was abandoned
const OPEN = new Set(['sent', 'unsent']); // statuses that hold pushes

// What the bot, the worker, the site, the VM and CI run. Docs and word lists are not code.
const IN = /^(src|worker\/src|worker\/migrations|panel|deploy|scripts|\.github|\.githooks)\//;
const TOP = new Set(['package.json', 'package-lock.json', '.env.example', '.gitignore', '.gitattributes',
  'worker/package.json', 'worker/package-lock.json', 'worker/wrangler.toml', 'worker/.dev.vars.example', 'lavalink/application.yml']);
const BINARY = /\.(png|jpe?g|gif|webp|ico|jar|psd)$/i;
const SECRET = new Set(['.env', 'worker/.dev.vars']); // never read, even if git stopped ignoring them

const abs = (f) => join(ROOT, f);
const read = (p) => { try { return readFileSync(p); } catch { return null; } };
// Line endings don't count as a change: the repository stores LF, editors on Windows may write CRLF.
const sha = (b) => b && createHash('sha256').update(b.toString('latin1').replace(/\r\n/g, '\n')).digest('hex');
const put = (from, to) => { mkdirSync(dirname(to), { recursive: true }); copyFileSync(from, to); };
// Windows can refuse a delete for a moment (EPERM, EBUSY) while something has the file open, such as a
// virus scan or the search indexer, so retry for about 4 s. (rmSync's own maxRetries skips EPERM in Node 24.)
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
function wipe(p) {
  for (let i = 1; ; i++) {
    try { return rmSync(p, { recursive: true, force: true }); } catch (err) {
      if (i > 5 || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(err.code)) throw err;
      pause(250 * i);
    }
  }
}
// The review is over once taken.json is gone. Remove it first, so a review/ folder that won't delete
// is only clutter (the next take clears it), never a review that `done` would promote a second time.
function endReview() {
  rmSync(TAKEN, { force: true });
  try { wipe(REVIEW); } catch (err) { console.warn(`Couldn't remove ${REVIEW} (${err.code}); it's left over, and the next take clears it.`); }
}
const json = (p, fallback) => { const b = read(p); return b ? JSON.parse(b) : fallback; };

function git(args, input) {
  const r = spawnSync('git', args, { cwd: ROOT, input, maxBuffer: 256 << 20 });
  if (r.error || r.status !== 0) return null;
  return r.stdout;
}

function walk(dir, root, out = []) {
  let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, root, out); else out.push(relative(root, p).replace(/\\/g, '/'));
  }
  return out;
}

// Tracked files plus new ones not yet added, minus whatever .gitignore keeps out.
function source() {
  const out = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']);
  if (out === null) { console.error('git ls-files failed: is git installed, and is this the repository?'); process.exit(1); }
  return out.toString('utf8').split('\0')
    .filter((f) => f && (IN.test(f) || TOP.has(f)) && !BINARY.test(f) && !SECRET.has(f) && existsSync(abs(f)));
}

// Each file's copy in a commit: origin/main is what the VM and the site run after the last push.
function at(ref, files) {
  const map = new Map();
  const out = files.length && git(['cat-file', '--batch'], files.map((f) => `${ref}:${f}`).join('\n') + '\n');
  if (!out) return map;
  let i = 0;
  for (const f of files) {
    const nl = out.indexOf(10, i);
    if (nl < 0) break;
    const [, type, size] = out.toString('utf8', i, nl).split(' ');
    i = nl + 1;
    if (type !== 'blob') continue; // "missing": not on GitHub yet
    map.set(f, out.subarray(i, i + Number(size)));
    i += Number(size) + 1;
  }
  return map;
}

const changed = () => [...new Set([...source(), ...walk(BASE, BASE)])].sort()
  .filter((f) => sha(read(abs(f))) !== sha(read(join(BASE, f))));
const taken = () => json(TAKEN, null);
const busy = (t) => t && Date.now() - t.at < STALE_REVIEW;
const openFindings = () => json(FINDINGS, []).filter((x) => x.status !== 'closed');

const [cmd = 'check', ...args] = process.argv.slice(2);
const files = args.filter((a) => !a.startsWith('--')).map((f) => relative(ROOT, resolve(ROOT, f)).replace(/\\/g, '/'));

if (cmd === 'gate') {
  // No security folder (a fresh clone, CI): nothing to hold.
  const held = existsSync(FINDINGS) ? openFindings().filter((x) => OPEN.has(x.status)) : [];
  for (const x of held) console.log(`  ${x.id}  ${x.severity}  ${[x.files].flat().join(', ')}  ${x.title}`);
  process.exit(held.length ? 1 : 0);
} else if (cmd === 'seed') {
  if (existsSync(BASE)) { console.error('A baseline already exists; not replacing it.'); process.exit(1); }
  mkdirSync(BASE, { recursive: true });
  const all = source();
  if (args.includes('--none')) {
    // Everything is unreviewed. Remember the committed code that existed before the routine, so its
    // flaws go to the user; work in progress (uncommitted) is a session's change like any other.
    const head = at('HEAD', all), initial = {};
    for (const f of all) if (head.has(f) && sha(head.get(f)) === sha(read(abs(f)))) initial[f] = sha(head.get(f));
    writeFileSync(INITIAL, JSON.stringify({ at: Date.now(), files: initial }));
  } else {
    for (const f of all) if (!files.includes(f)) put(abs(f), join(BASE, f));
  }
  if (!existsSync(FINDINGS)) writeFileSync(FINDINGS, '[]\n');
  console.log(`Baseline made; ${changed().length} file(s) left for review.`);
} else if (!existsSync(BASE)) {
  console.error('No baseline. Report this; do not seed: that would mark everything as reviewed.'); process.exit(1);
} else if (cmd === 'check') {
  const t = taken();
  if (busy(t)) { console.log('BUSY: another run is reviewing ' + t.files.join(', ')); process.exit(0); }
  const open = openFindings(), ch = changed();
  if (!ch.length && !open.length) { console.log('IDLE'); process.exit(0); }
  const pushed = at('origin/main', ch), initial = json(INITIAL, { files: {} }).files;
  console.log(`UNREVIEWED ${ch.length} file(s):`);
  for (const f of ch) {
    const s = existsSync(abs(f)) && statSync(abs(f));
    const notes = [!s ? 'deleted' : `edited ${Math.round((Date.now() - s.mtimeMs) / 60000)} min ago`];
    if (s && !existsSync(join(BASE, f))) notes.push('no reviewed version');
    if (s && initial[f] === sha(read(abs(f)))) notes.push('unchanged since the routine began');
    if (pushed.has(f) && sha(pushed.get(f)) !== sha(read(join(BASE, f)))) notes.push('pushed');
    console.log(`  ${f}  ${notes.join(', ')}`);
  }
  console.log(`OPEN FINDINGS ${open.length}:`);
  for (const x of open) console.log(`  ${x.id}  ${x.status}  ${x.severity}  ${[x.files].flat().join(', ')}  ${x.title}`);
} else if (cmd === 'take') {
  if (busy(taken())) { console.log('BUSY'); process.exit(1); }
  const ok = changed(), bad = files.filter((f) => !ok.includes(f));
  if (!files.length || bad.length) { console.error('Not an unreviewed file: ' + (bad.join(', ') || '(none named)')); process.exit(1); }
  wipe(REVIEW);
  mkdirSync(FROZEN, { recursive: true });
  let diff = '';
  const gone = files.filter((f) => !existsSync(abs(f))); // deleted: `done` removes their baseline copies
  for (const f of files) {
    if (!gone.includes(f)) put(abs(f), join(FROZEN, f));
    const a = `baseline/${f}`, b = `review/after/${f}`;
    const r = spawnSync('git', ['diff', '--no-index', '--no-color', '-U12', '--', existsSync(join(DIR, a)) ? a : '/dev/null', existsSync(join(DIR, b)) ? b : '/dev/null'],
      { cwd: DIR, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.error || r.status > 1) { wipe(REVIEW); console.error(`diff failed for ${f}: ${r.error || r.stderr}`); process.exit(1); }
    diff += `\n##### ${f}\n` + r.stdout;
  }
  writeFileSync(join(REVIEW, 'changes.diff'), diff);
  writeFileSync(TAKEN, JSON.stringify({ at: Date.now(), files, gone }));
  console.log(`Frozen ${files.length} file(s). Diff: ${join(REVIEW, 'changes.diff')}; full copies: ${FROZEN}`);
} else if (cmd === 'done') {
  const t = taken(); if (!t) { console.error('Nothing is being reviewed.'); process.exit(1); }
  // A frozen copy that's missing is a deletion only if the file was gone when taken. (Reviews taken before
  // `gone` was recorded: only if it's gone from the working tree too.) Otherwise the copy was lost, say
  // by a cleanup that failed partway: keep the baseline, so the file shows up as unreviewed again.
  const gone = new Set(t.gone ?? t.files.filter((f) => !existsSync(abs(f))));
  const lost = [];
  for (const f of t.files) {
    const b = join(FROZEN, f);
    if (existsSync(b)) put(b, join(BASE, f));
    else if (gone.has(f)) rmSync(join(BASE, f), { force: true });
    else lost.push(f);
  }
  endReview();
  console.log(`Reviewed ${t.files.length - lost.length} file(s).`);
  if (lost.length) console.warn(`No frozen copy of ${lost.join(', ')}: baseline left as it was (check lists any that still differ).`);
} else if (cmd === 'cancel') {
  endReview();
  console.log('Review dropped.');
} else {
  console.error('Unknown command: ' + cmd); process.exit(1);
}

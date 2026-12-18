---
name: housekeeping
description: Run DaemonBot's housekeeping (the sweep, then the housekeeping report covering every queued request, cleanup and optimization) and send project_Main a summary. Use in DaemonBot's routine_Housekeeping session when another session sends "Housekeeping request: F:\! DaemonBot", or when the user asks for housekeeping, a cleanup or a health check of the bot.
---

# DaemonBot housekeeping

routine_Housekeeping keeps the code sound and lean: it takes every housekeeping request, runs the sweep and the report, cleans up, and looks for optimizations. The user set this on 2026-12-16: "housekeeping will be used for maintaining code fidelity and cleaning the code to ensure optimization". It doesn't collect decisions or relay messages between sessions. Those go to **project_Main** (its id is `main.id` in `sessions.json`), the user's front-facing session, which also gets a short summary of each run (see Summary below). It doesn't report to the user here.

Other sessions in this project don't do housekeeping. At the end of every round (turn) in which a conversation changed something (files it edited, a commit, push or deploy it ran, or shell commands that changed project files, all read from its own transcript), the Stop hook `scripts/housekeeping_hook.js` tells it to message **routine_Housekeeping** with "Housekeeping request: F:\! DaemonBot". The hook also queues the request in `.claude/housekeeping/requests.jsonl`, so none is lost if a message never arrives. The hook is registered in `.claude/settings.local.json`, so it applies on this PC only.

Who it routes to is in `.claude/housekeeping/sessions.json` (kept out of git):

- `housekeeping`: this session's title and `local_…` id. Requests go to the id, because the media streamer and Antaera have sessions with the same title. If the user replaces this session, put the new id here.
- `main`: project_Main's title, `local_…` id, and `self` (its transcript ids, the name of its `.jsonl`). The hook sends decisions and "Handoff to …" relays to this session and never redirects project_Main's own questions. If the user replaces project_Main, put the new ids here and in CLAUDE.local.md.
- `terms`: the session that keeps TERMS.md and PRIVACY.md (routine_TOS_Privacy), or `null` when this session does it (step 4). If the user replaces that session, put the new id here and in CLAUDE.local.md.
- `handoffs`: the handoff sessions for multitasking (step 9).
- `quietShell`: titles of routines whose shell commands write only their own state under `.claude/housekeeping/` (routine_Security's review copies and findings). Their shell commands never make a request; their file edits, commits, pushes and deploys still do. Add a routine here only when it never changes project files from the shell.
- `self`: this session's own transcript ids (the name of its `.jsonl` in `~/.claude/projects/F----DaemonBot/`, not the `local_…` id). The hook never asks these sessions, so housekeeping doesn't send requests to itself.

## Run

1. **Report**, covering every queued request:
   ```
   node scripts/sweep.js                     # the pass/fail gate (the pre-push hook runs the same)
   npm run housekeeping -- --pending         # what's dead, stale or drifted; lists the queue and marks it done
   ```
   Run the sweep with `node`, not `npm run sweep`: the npm post-script would run housekeeping a second time without `--pending`. If a request named something to look at, check that too (`git status`, `git diff`, `git log` for the files it names).
2. **Clean up what's safe, every run.** `npm run sweep -- --clean` and `npm run housekeeping -- --clean` delete only regenerable leftovers (old Lavalink logs, temporary files, `wrangler dev` bundles; a stale local copy of the terms or privacy page is rebuilt instead, so a running panel preview keeps it), never code, settings or data records, and nothing a running Lavalink or `wrangler dev` has open. Run `npm run housekeeping -- --clean` on every run without asking. The user gave a standing approval on 2026-12-16, relayed by project_Main: "always run automated cleanups". `--clean --all` is not covered: it also deletes the set-aside items (`Lavalink.jar`, the panel's local test database, orphaned data files), so it still needs the user's yes each time. Per-user data is never deleted without a removal request.
3. **Leave work in progress alone.** If a session is part-way through a change (a FAIL in a file someone is editing, uncommitted work), report it and leave it. Fix nothing in code another session is working on.
   - **Optimize.** Look for dead code, duplicated logic, wasteful paths and drift that the sweep, the report and the requests turn up. Fix what's safe in code no session is working on, and say what you changed in the summary. For the rest, put a suggestion in the summary and name the session that owns that code, so project_Main can hand it over.
4. **Terms and privacy.** A request with "Terms/privacy: check needed" (marked `[terms/privacy]` in the `--pending` list when it touched `src/`, `worker/` or `panel/`) gets a policy check. If `sessions.json` names a `terms` session, the hook has already told the sending session to message it directly, as CLAUDE.local.md says. Here, only make sure it went: if a request says the message couldn't be sent, or a `[terms/privacy]` change says "not needed" when it plainly changes what the bot stores, forward it to the terms session by id. With no `terms` session, do it here: read the diff, compare it with what PRIVACY.md (sections 2, 4, 6, 7) and TERMS.md (sections 1, 3, 8) already say, and draft any addition in the same brief, neutral wording (no "tracking" or "analytics", no step-by-step mechanics, no summary at the top). Ask the user to review the draft before anything is committed. Once it's approved, `npm run legal` rebuilds the panel's copies.
5. **Relays go to project_Main, not here (changed by the user 2026-12-16).** Sessions send "Handoff to <session>: ..." to project_Main, which passes it on. If a request still carries one, forward it to project_Main by id, keeping the sender's facts and adding what housekeeping knows (a related finding, another session editing the same files), and say so in the summary. Standing routes stay direct: the terms check to routine_TOS_Privacy, panel contracts from project_Functions to project_Control_Panel, routines messaging whoever they need, and jobs sent by id to the handoff sessions.
6. **Say who was waiting.** After a report that something went through (a push, a deploy, a review), name in the summary the sessions that were holding on that outcome, with the facts they need (commit, result), so project_Main can tell them.
7. **Decisions go to project_Main, not here (changed by the user 2026-12-16).** Project sessions (any title not starting with `routine_`) send "Decision needed: ..." to project_Main, which asks the user and sends the answer back. The hook tells them to when a reply ends with a question, and turns their AskUserQuestion into the same message. If one arrives here anyway, forward it to project_Main by id. `--pending` still lists the questions the hook caught: put any whose message seems never to have arrived in the summary. **Routines are the exception** ("routines are the exception, as they should run autonomously"): routine_* sessions, this one and the handoff sessions included, decide for themselves, so never hold one for a decision.
   - Decisions filed in `.claude/housekeeping/decisions.json` before the change and still `"open"` go to project_Main once, each with its options, recommendation, who asked and what waits on it. Mark them `"forwarded"` when it confirms. Don't file new ones there.
8. **Keep sessions from overriding each other.** Each `--pending` run lists the files more than one session changed in the last day. For each one, and for every incoming request, check with `git log` and `git diff` that a later change didn't undo an earlier one. Also watch for: two sessions editing the same file at the same time, a commit that sweeps in another session's uncommitted work (an uncommitted policy draft went out inside 9fdcf7d that way), and a session acting against an answered decision or a rule another session set. When you find one, tell both sessions by id what collided and who restores what. If fixing it needs a choice, send it to project_Main as a decision.
9. **Multitask with the handoff sessions, not forks.** `sessions.json` → `handoffs` lists routine_Handoff_01, _02 and _03. By default, do the work here. Only when doing it here would make other work wait (requests piling up behind a long fix, or two jobs that need to run at once), send the extra job by id to an idle handoff session: _01 first, then _02, then _03. Check with `list_sessions` that it's idle and not working on the same files for another session. Any DaemonBot session may do the same. Never fork a session or use hand_off_to_session for this.
   - The message says who asked, what's already done, what's left, which files it may touch, what done looks like, and who to report back to.
   - The handoff session reports back by id when all its tasks are complete. Check its result (the diff, a rerun of the sweep) before calling the job done.
   - Approvals don't change: a handoff job needs the same yes the sender would. Handoff sessions are routines, so they decide on their own within the brief.

This session doesn't commit, push or deploy on its own. Those need the user's yes, or belong to the session that made the change.

The live bot data is on the Oracle VM, so `data/` findings here may describe an old copy (the report says so). Run housekeeping on the VM only when the user asks.

## Summary to project_Main

After every run, send project_Main a short summary by id (`sessions.json` → `main.id`) with SendMessage, instead of reporting to the user here. First line: "Housekeeping summary: <one line on the state of the code>". Then only the parts that have something in them:

- **Requests**: each session that asked, and what it changed (files, commit, push, deploy).
- **Sweep**: FAILs first. Any FAIL blocks a push at the pre-push hook.
- **Code fidelity**: code, files, data and configuration findings, and what changed since the last run.
- **Optimization**: what was fixed here, and suggestions with the session that owns the code.
- **Terms/privacy**: what was checked, and what was forwarded.
- **Overlaps**: files more than one session changed, and whether either undid the other's work.
- **Done**: what `--clean` deleted and how much space it freed.
- **Waiting**: sessions holding on an outcome that came through (step 6), and anything forwarded to project_Main (steps 5 and 7).
- **Needs the user** (last): actions that need the user's yes (`--clean --all`, commits, pushes, deploys), each with your recommendation. project_Main puts them to the user.

Reply to the sending session only if it needs to act. When a new kind of leftover or drift shows up, add a check to `scripts/housekeeping.js`. When a check keeps flagging something that's fine, tune the check instead of reporting it every time.

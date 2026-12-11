---
name: fusion
description: This skill should be used for any work in Autodesk Fusion through its local MCP server (autodesk-fusion) - running Fusion API scripts for design/CAD modelling, CAM/Manufacture setups and toolpaths, drawings (views, dimensions, PDF export), document open/save/close, or reading model data. Covers the guarded fusion-kit client, script conventions, drawing and CAM traps, and what to do when Fusion is busy, hung or crashed.
---

# Fusion via MCP

Fusion's MCP server (`http://127.0.0.1:27182/mcp`) runs every call at once: calls do not queue. A drawing call that waits on the AcCore helper runs a nested event loop, and a second script sent meanwhile executes inside it. That crashed Fusion (SIGSEGV in `FusionDocIpcServer::startCoreView`) or deadlocked it (`exportPDF` inside an open `addBaseView`). A client that gives up does not stop the script in Fusion. Everything below follows from this.

## Calling Fusion

- Send scripts only through the client: `bun scripts/fusion.js <script.ts> [--ro] [--timeout <sec>]`. Other tools: `--tool <name> '<json>'` (e.g. `fusion_mcp_update` for undo). Hooks deny direct `fusion_mcp_execute` / `fusion_mcp_update`; `fusion_mcp_read` (screenshots, docs, queries) passes only while Fusion is idle and unlocked.
- Run `bun scripts/fusion.js --status` before each call. It reads Fusion's logs and the lock; it never talks to Fusion.
- One operation per script. Keep a script under about 25 s; split long work into several scripts.
- Run the client with Bash `run_in_background: true` and wait for the completion notification. Do not poll Fusion while it runs. The client's own timeout is 15 min.
- Exit codes: 0 ok; 1 script error (response received); 2 usage; 3 refused, Fusion busy or lock held; 4 Fusion not running; 5 no response, the run may still be going (lock kept); 6 `--recover-prompt` sent but the AcCore prompt did not clear; 129/130/143 client killed (lock kept).
- After exit 5 or a kill, never resend. Check `--status` later; the next run clears the lock itself once the log shows the run finished. If it stays busy, ask the user.
- Never delete the lock file by hand (`~/Library/Caches/fusion-kit/fusion.lock`; `--status` shows it). `--clear-lock` removes it only when the logs prove the run is over.
- Read client warnings. "output of other run(s)" means an earlier script kept running and its output came back now. A missing START marker means Fusion ran something other than what was sent (a retained script): stop and ask the user to restart Fusion.

## Script conventions

- TypeScript only, never Python. `import { adsk } from '@adsk/fusion';`, top-level statements, `adsk.log()` for output. Fusion scripts cannot use Effect or other npm packages.
- Throw to report an error; that is the only error channel. Never call `ui.messageBox`: it waits for OK and the call never returns.
- Do not define `run()`; the connector may call it in addition to the top-level code (Anthropic cad-adapter notes; not verified here).
- `--ro` sends `readOnly: true`; Fusion enforces it. Use it for every read-only script.
- Fusion type-checks before running: there is no `Design.cast()` and `instanceof` fails. Narrow with `obj.objectType === adsk.fusion.Design.classType()`. Typings: `<Fusion.app>/Contents/Api/TypeScript/@adsk/fusion/*.d.ts`.
- Design API units are cm and radians. Drawing sheet coordinates are mm.
- `TemporaryBRepManager.createFromFile` reads SAT/SMT, not STEP. `addCenterPointRectangle` adds no horizontal/vertical constraints; add them before dimensioning or the solver rotates it.
- Call scripts with the Design workspace active. A call while Manufacture (CAM) was active crashed the connector wrapper.
- A modal dialog (including "Recovered Documents" after a crash) blocks every script. An open command dialog blocks modifying scripts; read-only ones still run. Close command dialogs with computer-use or end a command with `ui.terminateActiveCommand()`; ask the user about "Recovered Documents" (it decides which recovered work is kept).
- Save only when needed, once per script. A scripted save that collided with Fusion's autosave crashed Fusion.

## Drawings

Save the drawing before any risky call. One drawing operation per script. Details and evidence: [references/drawing-traps.md](references/drawing-traps.md).

- Add the new sheet's views before deleting old sheets; deleting first made the next `addBaseView` fail and Fusion crashed.
- No iso base views at scale ≠ 1: IsoTopRight at 0.6 failed, the retry at 0.5 hung Fusion.
- Views cannot be moved or deleted by the API; re-layout means a new sheet. Dimensions have no `deleteMe`.
- `Texts.add` (MTEXT) once hung 6 min. It can also return success and leave AcCore at the MTEXT corner prompt (`Specify opposite corner …` in the AcCore log) with no sign in Fusion's UI. The text is already committed; the client then refuses every call as busy. Run `--status` after every text add; for a stuck prompt see "Stuck AcCore prompt" below. When the user has opted in, the client can treat that leftover prompt as harmless: see "MTEXT echo exemption" below.
- After a failed or cancelled drawing call, save, close and reopen the drawing before the next drawing call; the AcCore command stream can be out of step.
- The automatic drawing leaves its auto-dimension command open: end it with `ui.terminateActiveCommand()`.
- An AcCoreConsole crash dialog on drawing close (after a successful save) is harmless; Fusion keeps running.
- Do not read `Text.textStyle`: it started MTEDIT in AcCore, timed out and left MTEDIT open.
- MTEXT, stale view geometry after UI edits, and milestones on unsaved documents: see [references/drawing-traps.md](references/drawing-traps.md).
- Check results in an exported PDF rather than on screen.

## CAM

- The CAM product exists only after the Manufacture workspace was opened once; switch back to Design before the next MCP call.
- Generate one operation per script. Poll `isGenerating` / `isGenerationCompleted` in later short scripts; do not wait inside one script.
- Never call a toolpath correct or safe: the API cannot read cutter positions and you cannot see Fusion's dialogs. Report what the API returned (`hasError`, `hasWarning`, `operationState`) and ask the user to run Simulate with stock and collision checks.
- Set parameters by name with `parameters.itemByName(…).expression`; string values need inner single quotes (`"'climb'"`). `nc_program_output_folder` takes forward slashes; post parameters take no units.
- Post only after every operation in the NC program generated without error. Then check `app.hasActiveJobs` in later short scripts until it is false.
- Start a job from an existing project's setups or saved operation templates. When a sequence has passed a real cut, offer to save it as a template.
- API details and sources, not yet run on a live Fusion: [references/cam-traps.md](references/cam-traps.md).

## Busy, hung or crashed

- `--status` busy, or exit 3: wait, check again later. If it does not clear, tell the user what `--status` shows and ask. Never force: no kill, no resend, no hand-deleted lock.
- Fusion not responding or crashed: tell the user. Do not restart Fusion yourself. After a restart, a "Recovered Documents" dialog blocks scripts until the user closes it.

### Stuck AcCore prompt

`bun scripts/fusion.js --recover-prompt` ends Fusion's active command with a fixed built-in script (`ui.terminateActiveCommand()`, logging `activeCommand` before and after), then polls the AcCore log for up to 10 s and prints `--status`.

- Use it only when all hold: `--status` shows the AcCore prompt as the only busy reason, a text or drawing call of yours just returned, and nothing else is running. The client refuses (exit 3) when a lock is held, an MCP execute or read is open, or a drawing command is open. It never runs automatically.
- The same prompt appears while the user drags a window selection in the drawing canvas; recovering then cancels the user's action. If a call of yours did not just return, ask the user instead.
- It cancels the pending command. A text added by `Texts.add` was committed in the call and normally stays; verify it afterwards (export a PDF). Tell the user you ran it and what `--status` showed.
- Exit 0: the prompt cleared. Exit 6: still stuck; do not resend. Press Esc in the Fusion drawing window (computer-use, see "UI input in Fusion"; a user's Esc cleared it, an agent's is untested) or ask the user to, then check `--status`.
- On a live Fusion (2026-12-10) `terminateActiveCommand` did not reach the MTEXT corner prompt left by `Texts.add`.

### MTEXT echo exemption (opt-in, supervised test)

`FUSION_KIT_MTEXT_ECHO_OK=1` in the client's environment lets it treat the MTEXT corner prompt that a successful `Texts.add` leaves in the AcCore log as harmless. Set it only when the user asked for it. Without it the client is strict: the prompt is a busy reason.

- The prompt is left out of the busy reasons only when all hold: the pending prompt is `Specify opposite corner [Height/Justify/Line spacing/Rotation/Style/Width/Columns]…`; the AcCore log's last command is `_MTEXT`; in FusionDrawing.log the latest `cmd will Start: MTEXT` is followed by `cmd Finished: MTEXT Reason: 1`; no drawing command is open; no MCP execute or read is open. Any other prompt stays busy.
- It stays visible. `--status` shows `pending prompt: <prompt> (treated as harmless MTEXT echo: opt-in)` and `mtext echo exemption: opted in (FUSION_KIT_MTEXT_ECHO_OK=1)`; the `--watch` state line reads `idle; accore pending prompt: <prompt> (treated as harmless MTEXT echo: opt-in)`. Every send while it is in effect prints one `fusion-kit warning: sending with accore pending prompt: …` line on stderr.
- Why: every `Texts.add` so far (6 of 6) committed its text inside the call. FusionDrawing.log shows `cmd will Start: MTEXT` and `cmd Finished: MTEXT Reason: 1` in the same second, yet the AcCore log ends at `Specify opposite corner [Height/Justify/Line spacing/Rotation/Style/Width/Columns]: x,y`. Fusion's forced autosave twice logged `Command: Saving ...` and `Save: Success` past that prompt. `terminateActiveCommand` does not reach it, so `--recover-prompt` cannot clear it.
- Counter-evidence: at 11:32 a text command did hang for 6 min, and a save during it failed with "another command in progress". During that hang FusionDrawing.log showed the MTEXT open (start 11:32:48, finish 11:39:08), so the FusionDrawing.log condition keeps such a case busy; a hang that FusionDrawing.log does not show is not caught.
- It is a supervised test. After each text added with the exemption on, save the drawing and check that the newest AcCore log (in the log dir `--status` prints) shows `Save: Success` for that save. On `Save: Fail`, "another command in progress", "no entity handle", or client exit 5: stop and ask the user.
- The hooks read the same variable from the agent's own environment. Set only on the client command, it does not reach them, so `fusion_mcp_read` stays blocked while the prompt is pending.

## Watching Fusion (for the user)

`bun scripts/fusion.js --watch [--since <n>] [--no-color]` prints one live stream until Ctrl-C, as `HH:MM:SS [source] text`: MCP execute/read start and end (with the fusion-kit run id), errors and autosave starts from the AppLogFile (`app`, follows a new AppLogFile after a Fusion restart), every AcCore line (`accore`, stamped with the time it was read), drawing command start/finish (`draw`), the hook audit log (`hook`), lock changes (`lock`) and the busy state whenever it changes (`state`). It starts with the last `n` (default 10) relevant lines of each log. It only reads files; it never sends anything to Fusion. Suggest it to the user who wants to follow what Fusion and the agents are doing. Agents check `--status`, never `--watch`: it does not exit.

## UI input in Fusion (computer-use)

- Prefer API scripts. Use computer-use clicks, typing, keys, drags, scrolls and menus in Fusion for what the MCP server and the API cannot do.
- A hook denies UI input into Fusion while the client lock exists or Fusion's AppLogFile shows an MCP execute or read in progress: input during a running script races it. Never start a script while you are mid-way through UI work, and never send UI input from one agent while another may run the client. Screenshots always pass.
- Drawing commands and AcCore prompts do not block UI input (UI work opens them itself), but they make the client refuse scripts as busy. Finish or cancel every UI command (Esc, close its dialog) before the next script, then check `--status`.
- After UI edits to a drawing view, the API reports stale view geometry until the drawing is closed and reopened (see [references/drawing-traps.md](references/drawing-traps.md)).
- Never resize, maximize or move the Fusion window.

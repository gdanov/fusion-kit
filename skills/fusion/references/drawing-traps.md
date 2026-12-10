# Drawing traps and how fusion-kit detects a busy Fusion

Observed on Fusion 2707.1.23 (macOS), 2026-12-10, unless a source is named.

## Drawing API traps

- Sheet delete order: deleting a drawing's existing sheets before any view on a new sheet references the design made the next `addBaseView` fail ("Failed: base view creation"), and Fusion crashed shortly after.
- `addBaseView` with IsoTopRight at scale 0.6 failed; a retry at 0.5 never returned and Fusion had to be force-quit.
- `doc.updateAllReferences()` throws "Design xref is not out of date" when the reference is current.
- Deleting a sheet does not mark the document modified.
- Drawing dimensions have no `deleteMe`; only undo, which undoes the whole script run.
- `Texts.add` (MTEXT): FusionDrawing.log shows `cmd will Start: MTEXT` at 11:32:48 and `cmd Finished: MTEXT` at 11:39:08.
- `Texts.add` (MTEXT) that returns success: FusionDrawing.log shows `cmd will Start: MTEXT` and `cmd Finished: MTEXT Reason: 1` in the same second, so the text is committed inside the call. The AcCore log can still end at the corner prompt, e.g. `Command: Specify opposite corner [Height/Justify/...]: 101.875000,83.200000`. Fusion's UI shows nothing. The guard reports busy and refuses every call. The user pressing Esc in the Fusion drawing window logged `Command: *Cancel*` and cleared it; the texts survived the Esc. Check `--status` after every text add. `--recover-prompt` (see SKILL.md) calls `UserInterface.terminateActiveCommand()`; on a live Fusion it did not reach this prompt. The drawing API (`drawing.d.ts`) has no cancel or terminate method of its own.
- MTEXT echo, supervised test: every `Texts.add` (6 of 6) committed its text inside the call (`cmd will Start: MTEXT` and `cmd Finished: MTEXT Reason: 1` in the same second) while the AcCore log ended at the corner prompt. Fusion's forced autosave twice logged `Command: Saving ...` and `Save: Success` past the prompt, so AcCore still accepted commands. Counter-evidence: the 11:32 text command above hung 6 min, and a save during it failed with "another command in progress". On the user's decision, `FUSION_KIT_MTEXT_ECHO_OK=1` (opt-in, default off) makes the guard treat this prompt as harmless under the conditions listed in SKILL.md ("MTEXT echo exemption"). After each text with the exemption on, save and check the AcCore log shows `Save: Success`; on `Save: Fail`, "another command in progress", "no entity handle", or client exit 5, stop and ask the user.
- Reading `Text.textStyle` started MTEDIT in AcCore and the call failed with "text style read timed out", leaving MTEDIT open. Do not read a text's style; check text in an exported PDF.
- MTEXT turns a line that starts with `1. ` into a numbered list item. Write plain lines, or set `bulletType` to None.
- After the user edits a view in the UI (rotate, move), the API still reports the old view geometry until the drawing is closed and reopened.
- `DataFile.createMilestone(name)` tags an existing version; it does not save. While the document is open with unsaved changes it is refused with "You must save your design before you can version it". Save first, then create the milestone.
- Only the automatic drawing mode works from the API; the design must be saved to the cloud first, and `createDrawing` can fail for about 30 s after a save (reported from another project; not verified here).
- Feature control frames for surface profile and datum identifiers on a round part's end face hung the drawing command (reported from another project; not verified here).

## Busy detection (lib/state.ts)

All from files in `~/Library/Application Support/Autodesk/Autodesk Fusion 360/<id>/logs/`:

- Newest `AppLogFile*.log` (one per Fusion start). Lines appear about 1 s after the call they log, so check `--status` a moment after a call returns rather than at once. A call start is `MCP:Execute.cpp:<n>: executeExecuteOperation called with payload: {...script...}` (reads: `MCP:Read.cpp:<n>: executeReadOperation`). Its end is `MCPAnalytics tracked: mcp_execute_<kind> (success=…, duration=…ms)` (reads: `mcp_read_<kind>`). Nested calls finish last-in-first-out, so starts minus ends = calls in progress. Logs of the crashed sessions end with unmatched starts.
- `FusionDrawing.log`: `<ts> I .<AcCore pid> cmd will Start: <CMD>` / `cmd Finished: <CMD> Reason: <n>`. An unmatched start of a live AcCore pid means a drawing command is running.
- Newest `AcCore*.log` (no timestamps): when AcCoreConsole runs and the last non-empty line is a prompt (`Specify…`, `Select…`, `Enter…`, `Press…`), AcCore waits for input. A prompt line that ends in `*Cancel*` (`Specify base point: *Cancel*` after the user cancels a UI rotate) is a cancelled command, not a pending prompt; a prompt followed by a typed answer on the same line (`Specify opposite corner […]: x,y`) still counts as pending. A window selection the user starts in the canvas also shows here ("Specify opposite corner"), so this can report busy while the user works in the drawing. `--recover-prompt` runs only when this prompt is the sole busy sign; it treats the prompt as cleared once the last line is no longer a prompt (`Command: `, `*Cancel*`) or AcCoreConsole has exited. With `FUSION_KIT_MTEXT_ECHO_OK=1` the MTEXT corner prompt is not a busy reason when the AcCore log's last `Command: _<NAME>` line is `_MTEXT`, FusionDrawing.log's latest `cmd will Start: MTEXT` has a later `cmd Finished: MTEXT Reason: 1`, and no drawing command or MCP call is open; `--status` and `--watch` still show the prompt with "(treated as harmless MTEXT echo: opt-in)".

The client puts `// fusion-kit run <uuid>` on the script's first line. Fusion logs the script text, so the log ties a start and its end to the run; this decides whether a lock left by a dead client can be cleared.

/** --recover-prompt: when it may run and the fixed script it sends. */
import { Array as A, Option } from "effect";
import type { Status } from "./state";

/**
 * The built-in script --recover-prompt sends. Not user-supplied. It ends Fusion's active command, the API counterpart
 * of pressing Esc, and logs the active command before and after.
 */
export const RECOVER_SCRIPT = [
  "import { adsk } from '@adsk/fusion';",
  "const ui = adsk.core.Application.get()?.userInterface;",
  "if (ui === undefined) { throw new Error('fusion-kit recover-prompt: no Application'); }",
  "adsk.log(`activeCommand before: ${ui.activeCommand}`);",
  "const terminated = ui.terminateActiveCommand();",
  "adsk.log(`terminateActiveCommand returned: ${terminated}`);",
  "adsk.log(`activeCommand after: ${ui.activeCommand}`);",
].join("\n");

/**
 * Reasons --recover-prompt must not run. Empty = allowed: a pending AcCore prompt is the only busy sign
 * (no open MCP execute or read, no open drawing command of a live AcCore pid, AppLogFile found).
 * Fusion not running and the lock are checked by the caller.
 */
export const recoverBlockers = (status: Status): ReadonlyArray<string> =>
  A.getSomes([
    Option.isNone(status.appLog) ? Option.some("cannot find Fusion's AppLogFile*.log; busy state unknown") : Option.none(),
    status.openExec > 0 ? Option.some(`${status.openExec} MCP execute call(s) started and not finished`) : Option.none(),
    status.openRead > 0 ? Option.some(`${status.openRead} MCP read call(s) started and not finished`) : Option.none(),
    ...A.map(status.drawingOpen, (c) => Option.some(`drawing command ${c.name} started ${c.ts} and not finished (FusionDrawing.log)`)),
    Option.isNone(status.acCorePrompt) ? Option.some("no AcCore prompt is pending (AcCore log); nothing to recover") : Option.none(),
  ]);

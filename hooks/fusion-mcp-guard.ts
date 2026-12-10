/**
 * PreToolUse guard for mcp__autodesk-fusion__* tools.
 * execute/update: always denied (they must go through the locked client).
 * read tools: denied while the client lock exists or Fusion's logs show a call in progress.
 */
import { Effect, Option } from "effect";
import { allow, clientCommand, deny, runHook, type Decision } from "../lib/hook";
import { lockPath, readLock, readStatus } from "../lib/state";

const READ_TOOLS = ["fusion_mcp_read", "fusion_mcp_electronics_read"];

const readGuard: Effect.Effect<Decision, { readonly message: string }> = Effect.gen(function* () {
  const lock = yield* readLock;
  const status = yield* readStatus;
  return Option.isSome(lock)
    ? deny(
        `Fusion read blocked: fusion-kit run ${lock.value.runId} holds the lock ${lockPath()} (${lock.value.state} since ${lock.value.startedAt}). MCP calls do not queue; a read during a running script can nest inside it and crash Fusion. Wait for the run, check \`${clientCommand()} --status\`, or ask the user.`,
      )
    : status.busy.length > 0
      ? deny(`Fusion read blocked: Fusion is busy (${status.busy.join("; ")}). Wait and check \`${clientCommand()} --status\`, or ask the user. Never force.`)
      : allow("read: no client lock, Fusion idle");
});

runHook((input) => {
  const tool = input.tool_name.replace(/^mcp__autodesk-fusion__/, "");
  return READ_TOOLS.includes(tool)
    ? readGuard
    : Effect.succeed(
        deny(
          tool === "fusion_mcp_execute"
            ? `Direct fusion_mcp_execute is blocked. Write the script to a .ts file and run \`${clientCommand()} <script.ts>\` (lock, busy check, run marker). Run it in the background with a long Bash timeout and wait for the notification; see the fusion skill.`
            : tool === "fusion_mcp_update"
              ? `Direct fusion_mcp_update is blocked. Use \`${clientCommand()} --tool fusion_mcp_update '<json args>'\` so it takes the lock and checks that Fusion is idle.`
              : `Fusion MCP tool ${tool} is not on the fusion-kit allow list. Use \`${clientCommand()} --tool ${tool} '<json args>'\`.`,
        ),
      );
});

export {};

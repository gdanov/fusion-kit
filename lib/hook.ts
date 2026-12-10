/** Claude Code PreToolUse hook plumbing: stdin JSON in, deny decision (or silence) out, one audit line per call. */
import { Console, Effect, Schema, pipe } from "effect";
import { appendFileSync, mkdirSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { FsError } from "./errors";
import { stateDir } from "./state";

export { clientCommand } from "./state";

export const HookInput = Schema.Struct({
  tool_name: Schema.String,
  tool_input: Schema.optionalWith(Schema.Unknown, { default: () => ({}) }),
});
export type HookInput = typeof HookInput.Type;

/** A guard's verdict. "allow" prints nothing, so the call goes through the normal permission flow. */
export type Decision = { readonly verdict: "allow" | "deny"; readonly reason: string };
export const allow = (reason: string): Decision => ({ verdict: "allow", reason });
export const deny = (reason: string): Decision => ({ verdict: "deny", reason });

/** Audit log of every hook decision; lives next to fusion.lock. */
export const auditLogPath = (): string => join(stateDir(), "fusion-kit-hooks.log");

const denyJson = (reason: string): string =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

/** First sentence of a reason, on one line, at most 160 characters. */
const shortReason = (reason: string): string => (reason.replace(/\s+/g, " ").trim().split(/(?<=\.) /)[0] ?? "").slice(0, 160);

const audit = (tool: string, decision: Decision): Effect.Effect<void> =>
  pipe(
    Effect.try({
      try: () => {
        mkdirSync(stateDir(), { recursive: true });
        appendFileSync(
          auditLogPath(),
          `${new Date().toISOString()} ${basename(Bun.main, extname(Bun.main))} ${tool} ${decision.verdict} ${shortReason(decision.reason)}\n`,
        );
      },
      catch: (e) => new FsError({ message: `fusion-kit hook could not write its audit log ${auditLogPath()}: ${String(e)}` }),
    }),
    Effect.catchAll((e) => Console.error(e.message)),
  );

const readInput = pipe(
  Effect.tryPromise(() => Bun.stdin.text()),
  Effect.flatMap(Schema.decodeUnknown(Schema.parseJson(HookInput))),
  Effect.mapError((e) => ({ message: `fusion-kit hook could not read its input: ${e.message}` })),
);

/**
 * Runs a PreToolUse hook. A "deny" from `decide` is printed as a deny decision; an "allow" prints nothing (a hook
 * "allow" would skip the user's permission prompt, which these guards must not do). Unreadable input or a failing
 * check denies with the cause in the reason. Every decision is appended to the audit log; a failed append is reported
 * on stderr and does not change the decision.
 */
export const runHook = <E extends { readonly message: string }>(decide: (input: HookInput) => Effect.Effect<Decision, E>): Promise<void> =>
  pipe(
    readInput,
    Effect.flatMap((input) =>
      pipe(
        decide(input),
        Effect.catchAll((e) => Effect.succeed(deny(`fusion-kit guard failed, denying to be safe: ${e.message}`))),
        Effect.catchAllDefect((d) => Effect.succeed(deny(`fusion-kit guard crashed, denying to be safe: ${String(d)}`))),
        Effect.map((decision) => ({ tool: input.tool_name, decision })),
      ),
    ),
    Effect.catchAll((e) => Effect.succeed({ tool: "-", decision: deny(e.message) })),
    Effect.catchAllDefect((d) => Effect.succeed({ tool: "-", decision: deny(`fusion-kit hook crashed, denying to be safe: ${String(d)}`) })),
    Effect.tap(({ tool, decision }) => audit(tool, decision)),
    Effect.flatMap(({ decision }) => (decision.verdict === "deny" ? Console.log(denyJson(decision.reason)) : Effect.void)),
    Effect.runPromise,
  );

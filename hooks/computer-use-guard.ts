/**
 * PreToolUse guard for mcp__computer-use__* tools: no mouse or keyboard input into Autodesk Fusion while an MCP call
 * may be running (client lock held, or an MCP execute/read open in Fusion's AppLogFile). Otherwise input passes.
 * Per-app tools (app_*) are judged by their `app` argument. Full-screen tools are judged by the frontmost app
 * at hook time. Screenshots, zoom and mouse moves always pass.
 */
import { Array as A, Effect, Option, Schema, pipe } from "effect";
import type { FsError } from "../lib/errors";
import { allow, clientCommand, deny, runHook, type Decision } from "../lib/hook";
import { lockPath, readLock, readStatus } from "../lib/state";

const APP_INPUT = ["app_click", "app_type", "app_key", "app_drag", "app_scroll", "app_menu", "app_focus", "app_bring_to_current_space"];
const SCREEN_INPUT = [
  "left_click",
  "right_click",
  "middle_click",
  "double_click",
  "triple_click",
  "type",
  "key",
  "scroll",
  "left_click_drag",
  "left_mouse_down",
  "left_mouse_up",
  "hold_key",
];
const APP_BATCH_SAFE = ["screenshot", "zoom"];
const SCREEN_BATCH_SAFE = ["screenshot", "zoom", "wait", "cursor_position", "mouse_move"];

const isFusion = (app: string): boolean => /com\.autodesk\.fusion|fusion/i.test(app);

const AppArgs = Schema.Struct({ app: Schema.optional(Schema.String), actions: Schema.optional(Schema.Array(Schema.Struct({ action: Schema.String }))) });

const args = (input: unknown) =>
  pipe(
    Schema.decodeUnknown(AppArgs)(input),
    Effect.orElseSucceed(() => ({ app: undefined, actions: undefined })),
  );

const lsappinfo = (argv: ReadonlyArray<string>): Effect.Effect<string, { readonly message: string }> =>
  pipe(
    Effect.try(() => Bun.spawnSync(["lsappinfo", ...argv])),
    Effect.mapError((e) => ({ message: `lsappinfo: ${String(e.error)}` })),
    Effect.filterOrFail(
      (r) => r.exitCode === 0,
      (r) => ({ message: `lsappinfo ${argv.join(" ")} exited ${r.exitCode}` }),
    ),
    Effect.map((r) => r.stdout.toString()),
  );

/** "<name> <bundle id>" of the frontmost app (FUSION_KIT_FRONTMOST overrides, for tests). */
const frontmost: Effect.Effect<string, { readonly message: string }> = pipe(
  Option.fromNullable(process.env.FUSION_KIT_FRONTMOST),
  Option.match({
    onSome: Effect.succeed,
    onNone: () =>
      pipe(
        lsappinfo(["front"]),
        Effect.flatMap((asn) => lsappinfo(["info", asn.trim()])),
        Effect.map((info) => {
          const name = /^"([^"]*)"/m.exec(info)?.[1] ?? "";
          const bundle = /bundleID="([^"]*)"/.exec(info)?.[1] ?? "";
          return `${name} ${bundle}`.trim();
        }),
        Effect.filterOrFail(
          (s) => s !== "",
          () => ({ message: "could not tell the frontmost app" }),
        ),
      ),
  }),
);

const unsafeActions = (actions: ReadonlyArray<{ readonly action: string }> | undefined, safe: ReadonlyArray<string>): boolean =>
  A.some(actions ?? [], (a) => !safe.includes(a.action));

/**
 * Why UI input into Fusion must wait now, if it must: the client lock, or MCP calls open in the AppLogFile. Drawing
 * commands and AcCore prompts do not count: UI work opens them itself.
 */
const mcpInFlight: Effect.Effect<Option.Option<string>, FsError> = Effect.gen(function* () {
  const lock = yield* readLock;
  const status = yield* readStatus;
  return Option.isSome(lock)
    ? Option.some(`fusion-kit run ${lock.value.runId} holds the lock ${lockPath()} (${lock.value.state} since ${lock.value.startedAt})`)
    : status.openExec + status.openRead > 0
      ? Option.some(`${status.openExec} MCP execute and ${status.openRead} MCP read call(s) started and not finished (AppLogFile)`)
      : Option.none();
});

const judgeFusionInput = (what: string): Effect.Effect<Decision, FsError> =>
  Effect.map(
    mcpInFlight,
    Option.match({
      onNone: () => allow(`${what} into Fusion: no client lock, no MCP call in flight`),
      onSome: (cause) =>
        deny(
          `${what} into Autodesk Fusion is blocked while an MCP call may run: ${cause}. UI input during a running script races it. Wait for the run to end, check \`${clientCommand()} --status\`, then retry; never force.`,
        ),
    }),
  );

runHook((input) => {
  const tool = input.tool_name.replace(/^mcp__computer-use__/, "");
  return Effect.gen(function* () {
    const a = yield* args(input.tool_input);
    const appIsFusion = isFusion(a.app ?? "");
    const screenInput = SCREEN_INPUT.includes(tool) || (tool === "computer_batch" && unsafeActions(a.actions, SCREEN_BATCH_SAFE));
    const front = screenInput ? yield* frontmost : "";
    const fusionInput: Option.Option<string> =
      APP_INPUT.includes(tool) && appIsFusion
        ? Option.some(tool)
        : tool === "app_batch" && appIsFusion && unsafeActions(a.actions, APP_BATCH_SAFE)
          ? Option.some("app_batch with input actions")
          : screenInput && isFusion(front)
            ? Option.some(`${tool} while Fusion is frontmost (${front})`)
            : Option.none();
    return yield* Option.match(fusionInput, {
      onSome: judgeFusionInput,
      onNone: () => Effect.succeed(allow(screenInput ? `frontmost app is not Fusion (${front})` : "no input into Fusion")),
    });
  });
});

export {};

/**
 * PreToolUse guard for mcp__computer-use__* tools: no mouse or keyboard input into Autodesk Fusion.
 * Per-app tools (app_*) are judged by their `app` argument. Full-screen tools are judged by the frontmost app
 * at hook time. Screenshots, zoom and mouse moves stay allowed.
 */
import { Array as A, Effect, Option, Schema, pipe } from "effect";
import { allow, deny, runHook, type Decision } from "../lib/hook";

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

const denyFusion = (what: string): Decision =>
  deny(
    `${what} into Autodesk Fusion is blocked: no computer-use input in Fusion (clicks there have resized the window and raced MCP scripts). Use Fusion API scripts via the fusion skill; screenshots stay allowed. Ask the user if UI work is unavoidable.`,
  );

runHook((input) => {
  const tool = input.tool_name.replace(/^mcp__computer-use__/, "");
  return Effect.gen(function* () {
    const a = yield* args(input.tool_input);
    const appIsFusion = isFusion(a.app ?? "");
    const screenInput = SCREEN_INPUT.includes(tool) || (tool === "computer_batch" && unsafeActions(a.actions, SCREEN_BATCH_SAFE));
    const front = screenInput ? yield* frontmost : "";
    return APP_INPUT.includes(tool) && appIsFusion
      ? denyFusion(`${tool}`)
      : tool === "app_batch" && appIsFusion && unsafeActions(a.actions, APP_BATCH_SAFE)
        ? denyFusion("app_batch with input actions")
        : screenInput && isFusion(front)
          ? denyFusion(`${tool} while Fusion is frontmost (${front})`)
          : allow(screenInput ? `frontmost app is not Fusion (${front})` : "no input into Fusion");
  });
});

export {};

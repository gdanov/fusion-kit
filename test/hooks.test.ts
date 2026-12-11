import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logStamp } from "../lib/state";
import { appLine, appendLog, envFor, fixture, runKit, type Fixture } from "./helpers";

const FUSION_HOOK = "hooks/fusion-mcp-guard.ts";
const CU_HOOK = "hooks/computer-use-guard.ts";
const FUSION_APP = "com.autodesk.fusion360";

type Decision = "deny" | "pass";

/** Runs a hook with a PreToolUse payload; "pass" = exit 0 with no output (normal permission flow). */
const decide = (hook: string, tool: string, input: unknown, env: Record<string, string>) =>
  Effect.map(
    runKit(hook, [], env, JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, cwd: "/x", session_id: "s" })),
    (r): { readonly decision: Decision; readonly reason: string; readonly code: number } => {
      const out = r.stdout.trim();
      const parsed = out === "" ? undefined : JSON.parse(out);
      return {
        code: r.code,
        decision: parsed?.hookSpecificOutput?.permissionDecision === "deny" ? "deny" : "pass",
        reason: parsed?.hookSpecificOutput?.permissionDecisionReason ?? "",
      };
    },
  );

const run = (eff: Effect.Effect<void>) => Effect.runPromise(eff);

describe("fusion-mcp-guard", () => {
  test("execute and update are always denied; unknown tools denied", () =>
    run(
      Effect.gen(function* () {
        const env = envFor(fixture());
        const exec = yield* decide(FUSION_HOOK, "mcp__autodesk-fusion__fusion_mcp_execute", { featureType: "script" }, env);
        const upd = yield* decide(FUSION_HOOK, "mcp__autodesk-fusion__fusion_mcp_update", {}, env);
        const other = yield* decide(FUSION_HOOK, "mcp__autodesk-fusion__fusion_mcp_new_thing", {}, env);
        expect([exec.decision, upd.decision, other.decision]).toEqual(["deny", "deny", "deny"]);
        expect(exec.reason).toContain("cli/fusion.ts");
        expect(exec.code).toBe(0);
      }),
    ));

  test("read passes when idle and unlocked", () =>
    run(
      Effect.gen(function* () {
        const r = yield* decide(FUSION_HOOK, "mcp__autodesk-fusion__fusion_mcp_read", { queryType: "document" }, envFor(fixture()));
        expect(r).toEqual({ code: 0, decision: "pass", reason: "" });
      }),
    ));

  test("read denied while the client lock exists", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        writeFileSync(
          join(f.stateDir, "fusion.lock"),
          JSON.stringify({ pid: process.pid, runId: "r1", tool: "fusion_mcp_execute", script: null, sha256: null, startedAt: "t", startedStamp: logStamp(new Date()), appLog: f.appLog, state: "running" }),
        );
        const r = yield* decide(FUSION_HOOK, "mcp__autodesk-fusion__fusion_mcp_read", {}, envFor(f));
        expect(r.decision).toBe("deny");
        expect(r.reason).toContain("holds the lock");
      }),
    ));

  test("read denied while the logs show an execute in progress", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        appendLog(f, appLine.start("x"));
        const r = yield* decide(FUSION_HOOK, "mcp__autodesk-fusion__fusion_mcp_read", {}, envFor(f));
        expect(r.decision).toBe("deny");
        expect(r.reason).toContain("busy");
      }),
    ));

  test("malformed hook input is denied", () =>
    run(
      Effect.gen(function* () {
        const r = yield* runKit(FUSION_HOOK, [], envFor(fixture()), "not json");
        expect(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
      }),
    ));
});

describe("computer-use-guard", () => {
  const notFront = { FUSION_KIT_FRONTMOST: "Firefox org.mozilla.firefox" };
  const fusionFront = { FUSION_KIT_FRONTMOST: `Autodesk Fusion ${FUSION_APP}` };
  type FusionState = "idle" | "locked" | "exec" | "read";
  const setState = (f: Fixture, state: FusionState): void =>
    state === "locked"
      ? writeFileSync(
          join(f.stateDir, "fusion.lock"),
          JSON.stringify({ pid: process.pid, runId: "r1", tool: "fusion_mcp_execute", script: null, sha256: null, startedAt: "t", startedStamp: logStamp(new Date()), appLog: f.appLog, state: "running" }),
        )
      : state === "exec"
        ? appendLog(f, appLine.start("x"))
        : state === "read"
          ? appendLog(f, appLine.readStart())
          : undefined;

  const fusionInputs: ReadonlyArray<readonly [string, unknown, Record<string, string>]> = [
    ["app_click", { app: FUSION_APP, coordinate: [1, 1] }, notFront],
    ["app_type", { app: FUSION_APP, text: "x" }, notFront],
    ["app_key", { app: FUSION_APP, combo: "escape" }, notFront],
    ["app_drag", { app: FUSION_APP }, notFront],
    ["app_scroll", { app: FUSION_APP, dy: 1 }, notFront],
    ["app_menu", { app: FUSION_APP, path: ["File"] }, notFront],
    ["app_batch", { app: FUSION_APP, actions: [{ action: "screenshot" }, { action: "click" }] }, notFront],
    ["left_click", { coordinate: [1, 1] }, fusionFront],
    ["type", { text: "x" }, fusionFront],
    ["key", { text: "Escape" }, fusionFront],
    ["computer_batch", { actions: [{ action: "screenshot" }, { action: "left_click" }] }, fusionFront],
  ];
  const neverFusionInput: ReadonlyArray<readonly [string, unknown, Record<string, string>]> = [
    ["app_click", { app: "com.apple.TextEdit", coordinate: [1, 1] }, notFront],
    ["app_screenshot", { app: FUSION_APP }, notFront],
    ["app_batch", { app: FUSION_APP, actions: [{ action: "screenshot" }, { action: "zoom" }] }, notFront],
    ["left_click", { coordinate: [1, 1] }, notFront],
    ["computer_batch", { actions: [{ action: "screenshot" }, { action: "zoom" }] }, fusionFront],
    ["screenshot", {}, fusionFront],
  ];
  const cases: ReadonlyArray<readonly [string, unknown, Record<string, string>, FusionState, Decision]> = [
    ...fusionInputs.flatMap(([tool, input, env]) =>
      (["idle", "locked", "exec", "read"] as const).map((s): readonly [string, unknown, Record<string, string>, FusionState, Decision] => [
        tool,
        input,
        env,
        s,
        s === "idle" ? "pass" : "deny",
      ]),
    ),
    ...neverFusionInput.flatMap(([tool, input, env]) =>
      (["idle", "locked"] as const).map((s): readonly [string, unknown, Record<string, string>, FusionState, Decision] => [tool, input, env, s, "pass"]),
    ),
  ];

  test.each(
    cases.map(([tool, input, env, state, want]): readonly [string, string, unknown, Record<string, string>, FusionState, Decision] => [
      `${tool} ${JSON.stringify(input)} front=${env.FUSION_KIT_FRONTMOST} ${state} -> ${want}`,
      tool,
      input,
      env,
      state,
      want,
    ]),
  )(
    "%s",
    (_name, tool, input, env, state, want) =>
      run(
        Effect.gen(function* () {
          const f = fixture();
          setState(f, state);
          const r = yield* decide(CU_HOOK, `mcp__computer-use__${tool}`, input, envFor(f, env));
          expect(r.decision).toBe(want);
          expect(r.code).toBe(0);
        }),
      ),
  );

  test("deny reason names the lock and the --status command", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        setState(f, "locked");
        const r = yield* decide(CU_HOOK, "mcp__computer-use__app_click", { app: FUSION_APP }, envFor(f));
        expect(r.reason).toContain("holds the lock");
        expect(r.reason).toContain("--status");
      }),
    ));

  test("an open drawing command or AcCore prompt does not block UI input", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        writeFileSync(join(f.logDir, "FusionDrawing.log"), `${logStamp(new Date())} I .${process.pid} cmd will Start: MTEXT\n`);
        const read = yield* decide(FUSION_HOOK, "mcp__autodesk-fusion__fusion_mcp_read", {}, envFor(f));
        const r = yield* decide(CU_HOOK, "mcp__computer-use__app_click", { app: FUSION_APP }, envFor(f));
        expect(read.decision).toBe("deny");
        expect(r.decision).toBe("pass");
      }),
    ));

  test("real frontmost lookup (lsappinfo) works; clicks pass while idle", () =>
    run(
      Effect.gen(function* () {
        const r = yield* decide(CU_HOOK, "mcp__computer-use__left_click", { coordinate: [1, 1] }, envFor(fixture()));
        expect(r.decision).toBe("pass");
        expect(r.code).toBe(0);
      }),
    ));
});

describe("audit log", () => {
  const ISO = "\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z";
  const auditLines = (f: Fixture): ReadonlyArray<string> =>
    readFileSync(join(f.stateDir, "fusion-kit-hooks.log"), "utf8").split("\n").filter((l) => l !== "");

  test("every invocation appends one line: time, hook, tool, verdict, short reason", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        yield* decide(FUSION_HOOK, "mcp__autodesk-fusion__fusion_mcp_execute", {}, envFor(f));
        yield* decide(FUSION_HOOK, "mcp__autodesk-fusion__fusion_mcp_read", {}, envFor(f));
        yield* decide(CU_HOOK, "mcp__computer-use__app_click", { app: FUSION_APP }, envFor(f));
        yield* decide(CU_HOOK, "mcp__computer-use__list_apps", {}, envFor(f));
        yield* runKit(FUSION_HOOK, [], envFor(f), "not json");
        const lines = auditLines(f);
        expect(lines).toHaveLength(5);
        expect(lines[0]).toMatch(new RegExp(`^${ISO} fusion-mcp-guard mcp__autodesk-fusion__fusion_mcp_execute deny Direct fusion_mcp_execute is blocked\\.$`));
        expect(lines[1]).toMatch(new RegExp(`^${ISO} fusion-mcp-guard mcp__autodesk-fusion__fusion_mcp_read allow read: no client lock, Fusion idle$`));
        expect(lines[2]).toMatch(new RegExp(`^${ISO} computer-use-guard mcp__computer-use__app_click allow app_click into Fusion: no client lock, no MCP call in flight$`));
        expect(lines[3]).toMatch(new RegExp(`^${ISO} computer-use-guard mcp__computer-use__list_apps allow no input into Fusion$`));
        expect(lines[4]).toMatch(new RegExp(`^${ISO} fusion-mcp-guard - deny fusion-kit hook could not read its input: `));
        expect(lines.every((l) => l.length < 260)).toBe(true);
      }),
    ));

  test("a failing audit write is reported on stderr and does not change the decision", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const blocker = join(f.dir, "not-a-dir");
        writeFileSync(blocker, "");
        const env = envFor(f, { FUSION_KIT_STATE_DIR: join(blocker, "state") });
        const denied = yield* runKit(FUSION_HOOK, [], env, JSON.stringify({ tool_name: "mcp__autodesk-fusion__fusion_mcp_execute", tool_input: {} }));
        const passed = yield* runKit(CU_HOOK, [], env, JSON.stringify({ tool_name: "mcp__computer-use__list_apps", tool_input: {} }));
        expect(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
        expect(denied.code).toBe(0);
        expect(denied.stderr).toContain("could not write its audit log");
        expect(passed.stdout).toBe("");
        expect(passed.code).toBe(0);
        expect(passed.stderr).toContain("could not write its audit log");
      }),
    ));
});

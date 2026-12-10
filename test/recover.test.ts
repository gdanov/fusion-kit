import { describe, expect, test } from "bun:test";
import { Effect, Ref } from "effect";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logStamp } from "../lib/state";
import { appLine, appendLog, envFor, fakeFusion, fixture, runKit, type Fixture } from "./helpers";

const CLIENT = "cli/fusion.ts";
const RUN = "11111111-2222-4333-8444-555555555555";
const PROMPT = "Command: Specify opposite corner [Height/Justify/Line spacing/Rotation/Style/Width/Columns]: 101.875000,83.200000";

const acCoreLog = (f: Fixture) => join(f.logDir, "AcCore20261210.log");
const lockFile = (f: Fixture) => join(f.stateDir, "fusion.lock");

/** Fixture whose AcCore log ends at the MTEXT corner prompt, as Texts.add left it. */
const stuck = (): Fixture => {
  const f = fixture();
  writeFileSync(acCoreLog(f), `Command: _MTEXT\r\nCurrent text style:  "Standard"  Text height:  3.5\r\nSpecify first corner: 100,80\r\n${PROMPT}\r\n`);
  return f;
};

const clearPrompt = (f: Fixture) => appendFileSync(acCoreLog(f), "Command: *Cancel*\r\nCommand: \r\n");

const env = (f: Fixture, url: string, extra: Record<string, string> = {}) =>
  envFor(f, { FUSION_KIT_PROCS: "fusion,accore", FUSION_KIT_MCP_URL: url, FUSION_KIT_RECOVER_WAIT_SEC: "1", ...extra });

const run = (eff: Effect.Effect<void>) => Effect.runPromise(eff);

describe("--recover-prompt", () => {
  test("only an AcCore prompt pending: sends the built-in script, prompt clears, exit 0, lock released", () =>
    run(
      Effect.gen(function* () {
        const f = stuck();
        const sent = yield* Ref.make<ReadonlyArray<string>>([]);
        const fake = fakeFusion(f, 0, (s) => {
          Effect.runSync(Ref.update(sent, (a) => [...a, s]));
          clearPrompt(f);
        });
        const r = yield* runKit(CLIENT, ["--recover-prompt"], env(f, fake.url));
        fake.stop();
        expect(r.code).toBe(0);
        expect(yield* fake.calls).toBe(1);
        const scripts = yield* Ref.get(sent);
        expect(scripts[0]).toContain("terminateActiveCommand()");
        expect(scripts[0]).toMatch(/^\/\/ fusion-kit run [0-9a-f-]{36}/);
        expect(r.stderr).toContain("Specify opposite corner");
        expect(r.stdout).toContain("pending prompt: (none)");
        expect(r.stdout).toContain("busy: no (idle)");
        expect(r.stdout).toContain("AcCore prompt cleared");
        expect(existsSync(lockFile(f))).toBe(false);
      }),
    ));

  test("prompt still there after the wait: exit 6, tells the user to press Esc", () =>
    run(
      Effect.gen(function* () {
        const f = stuck();
        const fake = fakeFusion(f);
        const r = yield* runKit(CLIENT, ["--recover-prompt"], env(f, fake.url));
        fake.stop();
        expect(r.code).toBe(6);
        expect(yield* fake.calls).toBe(1);
        expect(r.stderr).toContain("press Esc in the Fusion drawing window");
        expect(r.stdout).toContain("AcCore is waiting at a prompt");
        expect(existsSync(lockFile(f))).toBe(false);
      }),
    ), 15_000);

  test("refused while an MCP execute is open", () =>
    run(
      Effect.gen(function* () {
        const f = stuck();
        appendLog(f, appLine.start("someone else's script"));
        const fake = fakeFusion(f);
        const r = yield* runKit(CLIENT, ["--recover-prompt"], env(f, fake.url));
        fake.stop();
        expect(r.code).toBe(3);
        expect(r.stderr).toContain("1 MCP execute call(s) started and not finished");
        expect(yield* fake.calls).toBe(0);
        expect(existsSync(lockFile(f))).toBe(false);
      }),
    ));

  test("refused while the lock is held by a live client", () =>
    run(
      Effect.gen(function* () {
        const f = stuck();
        writeFileSync(
          lockFile(f),
          JSON.stringify({
            pid: process.pid,
            runId: RUN,
            tool: "fusion_mcp_execute",
            script: "/x/text.ts",
            sha256: "0",
            startedAt: new Date().toISOString(),
            startedStamp: logStamp(new Date()),
            appLog: f.appLog,
            state: "running",
          }),
        );
        const fake = fakeFusion(f);
        const r = yield* runKit(CLIENT, ["--recover-prompt"], env(f, fake.url));
        fake.stop();
        expect(r.code).toBe(3);
        expect(r.stderr).toContain("is held");
        expect(yield* fake.calls).toBe(0);
        expect(existsSync(lockFile(f))).toBe(true);
      }),
    ));

  test("refused while a drawing command of a live AcCore pid is open", () =>
    run(
      Effect.gen(function* () {
        const f = stuck();
        writeFileSync(join(f.logDir, "FusionDrawing.log"), `20261210T113248 I .${process.pid} cmd will Start: MTEXT\n`);
        const fake = fakeFusion(f);
        const r = yield* runKit(CLIENT, ["--recover-prompt"], env(f, fake.url));
        fake.stop();
        expect(r.code).toBe(3);
        expect(r.stderr).toContain("drawing command MTEXT");
        expect(yield* fake.calls).toBe(0);
      }),
    ));

  test("refused when no AcCore prompt is pending", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        writeFileSync(acCoreLog(f), "Command: *Cancel*\r\nCommand: \r\n");
        const fake = fakeFusion(f);
        const r = yield* runKit(CLIENT, ["--recover-prompt"], env(f, fake.url));
        fake.stop();
        expect(r.code).toBe(3);
        expect(r.stderr).toContain("no AcCore prompt is pending");
        expect(yield* fake.calls).toBe(0);
      }),
    ));

  test("Fusion not running: exit 4, nothing sent", () =>
    run(
      Effect.gen(function* () {
        const f = stuck();
        const fake = fakeFusion(f);
        const r = yield* runKit(CLIENT, ["--recover-prompt"], env(f, fake.url, { FUSION_KIT_PROCS: "" }));
        fake.stop();
        expect(r.code).toBe(4);
        expect(yield* fake.calls).toBe(0);
      }),
    ));
});

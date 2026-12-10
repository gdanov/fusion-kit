import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logStamp, pidAlive } from "../lib/state";
import { DEAD_PID, appLine, appendLog, envFor, fakeFusion, fixture, runKit, type Fixture } from "./helpers";

const CLIENT = "cli/fusion.ts";
const RUN = "11111111-2222-4333-8444-555555555555";

const writeScript = (f: Fixture): string => {
  const p = join(f.dir, "probe.ts");
  writeFileSync(p, "import { adsk } from '@adsk/fusion';\nadsk.log('hello');\n");
  return p;
};

const lockFile = (f: Fixture) => join(f.stateDir, "fusion.lock");

const writeLockFile = (f: Fixture, pid: number, state = "running") =>
  writeFileSync(
    lockFile(f),
    JSON.stringify({
      pid,
      runId: RUN,
      tool: "fusion_mcp_execute",
      script: "/x/probe.ts",
      sha256: "0",
      startedAt: new Date().toISOString(),
      startedStamp: logStamp(new Date()),
      appLog: f.appLog,
      state,
    }),
  );

const lockState = (f: Fixture): string => JSON.parse(readFileSync(lockFile(f), "utf8")).state;

const run = (eff: Effect.Effect<void>) => Effect.runPromise(eff);

describe("client guard", () => {
  test("dead pid fixture really is dead", () => {
    expect(pidAlive(DEAD_PID)).toBe(false);
    expect(pidAlive(process.pid)).toBe(true);
  });

  test("idle: sends, releases the lock, markers come back", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const fake = fakeFusion(f);
        const r = yield* runKit(CLIENT, [writeScript(f)], envFor(f, { FUSION_KIT_MCP_URL: fake.url }));
        fake.stop();
        expect(r.code).toBe(0);
        expect(r.stdout).toMatch(/RUN [0-9a-f-]{36} START/);
        expect(r.stdout).toMatch(/RUN [0-9a-f-]{36} DONE/);
        expect(r.stderr).not.toContain("warning");
        expect(existsSync(lockFile(f))).toBe(false);
        expect(yield* fake.calls).toBe(1);
        expect(readFileSync(f.appLog, "utf8")).toMatch(/fusion-kit run [0-9a-f-]{36}/);
      }),
    ));

  test("busy log (execute without completion): refuses, sends nothing", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        appendLog(f, appLine.start("someone else's script"));
        const fake = fakeFusion(f);
        const r = yield* runKit(CLIENT, [writeScript(f)], envFor(f, { FUSION_KIT_MCP_URL: fake.url }));
        fake.stop();
        expect(r.code).toBe(3);
        expect(r.stderr).toContain("Fusion is busy");
        expect(yield* fake.calls).toBe(0);
        expect(existsSync(lockFile(f))).toBe(false);
      }),
    ));

  test("open drawing command of a live AcCore pid: refuses", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        writeFileSync(join(f.logDir, "FusionDrawing.log"), `20261210T113248 I .${process.pid} cmd will Start: MTEXT\n`);
        const r = yield* runKit(CLIENT, [writeScript(f)], envFor(f));
        expect(r.code).toBe(3);
        expect(r.stderr).toContain("drawing command MTEXT");
      }),
    ));

  test("open drawing command of a dead AcCore pid is ignored", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        writeFileSync(join(f.logDir, "FusionDrawing.log"), `20261210T113248 I .${DEAD_PID} cmd will Start: MTEXT\n`);
        const r = yield* runKit(CLIENT, ["--status"], envFor(f));
        expect(r.code).toBe(0);
      }),
    ));

  test("pending AcCore prompt with AcCore running: refuses", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        writeFileSync(join(f.logDir, "AcCore20261210.log"), "Command: _VIEWBASE\r\nSelect orientation [Current/Top] <>\r\n");
        const r = yield* runKit(CLIENT, [writeScript(f)], envFor(f, { FUSION_KIT_PROCS: "fusion,accore" }));
        expect(r.code).toBe(3);
        expect(r.stderr).toContain("AcCore is waiting at a prompt");
      }),
    ));

  test("Fusion not running: exit 4", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const r = yield* runKit(CLIENT, [writeScript(f)], envFor(f, { FUSION_KIT_PROCS: "" }));
        expect(r.code).toBe(4);
      }),
    ));

  test("lock held by a live client: refuses", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        writeLockFile(f, process.pid);
        const r = yield* runKit(CLIENT, [writeScript(f)], envFor(f));
        expect(r.code).toBe(3);
        expect(r.stderr).toContain(`client pid ${process.pid} is still running`);
        expect(existsSync(lockFile(f))).toBe(true);
      }),
    ));

  test("stale lock, dead pid, log shows the run started but not finished: refuses with 'may still be running'", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        writeLockFile(f, DEAD_PID, "possibly-running");
        appendLog(f, appLine.start(`// fusion-kit run ${RUN}\nimport { adsk } from '@adsk/fusion';`));
        const r = yield* runKit(CLIENT, [writeScript(f)], envFor(f));
        expect(r.code).toBe(3);
        expect(r.stderr).toContain(`Fusion may still be running run ${RUN}`);
        const clear = yield* runKit(CLIENT, ["--clear-lock"], envFor(f));
        expect(clear.code).toBe(3);
        expect(existsSync(lockFile(f))).toBe(true);
      }),
    ));

  test("stale lock, dead pid, log shows the run finished: cleared and the new run goes through", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        writeLockFile(f, DEAD_PID, "possibly-running");
        appendLog(f, appLine.start(`// fusion-kit run ${RUN}\nx`), appLine.start("nested"), appLine.end(), appLine.end());
        const fake = fakeFusion(f);
        const r = yield* runKit(CLIENT, [writeScript(f)], envFor(f, { FUSION_KIT_MCP_URL: fake.url }));
        fake.stop();
        expect(r.code).toBe(0);
        expect(r.stderr).toContain(`cleared stale lock of run ${RUN}`);
        expect(existsSync(lockFile(f))).toBe(false);
      }),
    ));

  test("--clear-lock clears only a proven-finished lock", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        writeLockFile(f, DEAD_PID);
        appendLog(f, appLine.start(`// fusion-kit run ${RUN}\nx`), appLine.end());
        const r = yield* runKit(CLIENT, ["--clear-lock"], envFor(f));
        expect(r.code).toBe(0);
        expect(r.stdout).toContain(`lock of run ${RUN} cleared`);
        expect(existsSync(lockFile(f))).toBe(false);
      }),
    ));

  test("client timeout: exit 5, lock kept as possibly-running, then the next run is refused", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const fake = fakeFusion(f, 3000);
        const r = yield* runKit(CLIENT, [writeScript(f), "--timeout", "1"], envFor(f, { FUSION_KIT_MCP_URL: fake.url }));
        expect(r.code).toBe(5);
        expect(r.stderr).toContain("Do NOT resend");
        expect(lockState(f)).toBe("possibly-running");
        const again = yield* runKit(CLIENT, [writeScript(f)], envFor(f, { FUSION_KIT_MCP_URL: fake.url }));
        expect(again.code).toBe(3);
        expect(again.stderr).toContain("may still be running");
        yield* Effect.sleep(3500);
        const later = yield* runKit(CLIENT, ["--status"], envFor(f));
        expect(later.stdout).toContain("finished at");
        fake.stop();
        expect(yield* fake.calls).toBe(1);
      }),
    ), 20_000);

  test("SIGTERM while waiting: exit 143, lock kept as possibly-running", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const fake = fakeFusion(f, 4000);
        const r = yield* runKit(CLIENT, [writeScript(f)], envFor(f, { FUSION_KIT_MCP_URL: fake.url }), undefined, (p) =>
          setTimeout(() => p.kill("SIGTERM"), 1500),
        );
        fake.stop();
        expect(r.code).toBe(143);
        expect(lockState(f)).toBe("possibly-running");
      }),
    ), 20_000);

  test("MCP server unreachable before sending: lock released, exit 4", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const r = yield* runKit(CLIENT, [writeScript(f)], envFor(f));
        expect(r.code).toBe(4);
        expect(r.stderr).toContain("lock released");
        expect(existsSync(lockFile(f))).toBe(false);
      }),
    ));

  test("--status reports idle and exits 0", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const r = yield* runKit(CLIENT, ["--status"], envFor(f));
        expect(r.code).toBe(0);
        expect(r.stdout).toContain("busy: no (idle)");
      }),
    ));
});

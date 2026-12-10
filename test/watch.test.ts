import { describe, expect, test } from "bun:test";
import { Effect, pipe } from "effect";
import { appendFileSync, existsSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logStamp } from "../lib/state";
import { appLine, appendLog, envFor, fakeFusion, fixture, runKit, type Fixture } from "./helpers";

const CLIENT = "cli/fusion.ts";
const RUN = "11111111-2222-4333-8444-555555555555";
const RUN2 = "66666666-7777-4888-8999-aaaaaaaaaaaa";

const acCoreLog = (f: Fixture) => join(f.logDir, "AcCore20261210.log");
const drawingLog = (f: Fixture) => join(f.logDir, "FusionDrawing.log");
const hookLog = (f: Fixture) => join(f.stateDir, "fusion-kit-hooks.log");
const lockFile = (f: Fixture) => join(f.stateDir, "fusion.lock");

const stamp = () => logStamp(new Date());
const tagged = (run: string) => `// fusion-kit run ${run}\nimport { adsk } from '@adsk/fusion';\nadsk.log("x");`;
const drawLine = (what: string) => `${stamp()} I .${process.pid} ${what}`;

const writeLock = (f: Fixture, state: string) =>
  writeFileSync(
    lockFile(f),
    JSON.stringify({
      pid: process.pid,
      runId: RUN2,
      tool: "fusion_mcp_execute",
      script: "/x/probe.ts",
      sha256: "0",
      startedAt: new Date().toISOString(),
      startedStamp: stamp(),
      appLog: f.appLog,
      state,
    }),
  );

const later = (ms: number, act: () => void): Effect.Effect<void> => pipe(Effect.sleep(ms), Effect.zipRight(Effect.sync(act)));

const watchEnv = (f: Fixture, ms: number, extra: Record<string, string> = {}) =>
  envFor(f, { FUSION_KIT_WATCH_MS: String(ms), FUSION_KIT_WATCH_POLL_MS: "200", TZ: process.env.TZ ?? "UTC", ...extra });

/** Index of the first stdout line matching `re`, -1 when none does. */
const at = (lines: ReadonlyArray<string>, re: RegExp): number => lines.findIndex((l) => re.test(l));

const LINE = /^\d\d:\d\d:\d\d \[(app|accore|draw|hook|lock|state)\]\s+\S/;

const run = (eff: Effect.Effect<void>) => Effect.runPromise(eff);

describe("--watch", () => {
  test("backlog: last N relevant lines per source, filtered and formatted", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        appendLog(
          f,
          appLine.start(tagged(RUN)),
          `${stamp()} I .1 MCP:Script.cpp:389: executeScript called with params: {"script":"// fusion-kit run ${RUN}\\nthrow new Error('Failed')"}`,
          `${stamp()} I .1 something unrelated`,
          appLine.end("success=false, duration=4311ms, reason=UnknownError"),
          "Error: GETLASTERROR: Failed: base view creation.",
          `${stamp()} I 43763773 Started forced Autosave for: 922995 X-Stand MILLING Drawing. Document Type is: Fusion Drawing Document`,
          appLine.readStart(),
          appLine.readEnd(),
        );
        writeFileSync(acCoreLog(f), "Command: _MTEXT\r\n\r\nSpecify first corner: 1,2\r\nCommand: *Cancel*\r\n");
        writeFileSync(drawingLog(f), [drawLine("cmd will Start: MTEXT"), drawLine("Canvas Open"), drawLine("cmd Finished: MTEXT Reason: 1"), ""].join("\n"));
        writeFileSync(hookLog(f), "2026-12-10T17:25:43.623Z fusion-mcp-guard mcp__autodesk-fusion__fusion_mcp_execute deny use the client\n");
        const fake = fakeFusion(f);
        const r = yield* runKit(CLIENT, ["--watch", "--since", "10"], watchEnv(f, 600, { FUSION_KIT_MCP_URL: fake.url }));
        fake.stop();
        const lines = r.stdout.trimEnd().split("\n");
        expect(r.code).toBe(0);
        expect(yield* fake.calls).toBe(0);
        expect(r.stdout).not.toContain("\x1b[");
        expect(lines.every((l) => LINE.test(l))).toBe(true);
        expect(r.stdout).toContain(`[app]    following AppLogFile20261210T090000.log`);
        expect(r.stdout).toContain(`[app]    MCP execute start, fusion-kit run ${RUN}`);
        expect(r.stdout).not.toContain("executeScript");
        expect(r.stdout).not.toContain("something unrelated");
        expect(r.stdout).toContain("[app]    MCP end mcp_execute_script (success=false, duration=4311ms, reason=UnknownError)");
        expect(r.stdout).toContain("[app]    Error: GETLASTERROR: Failed: base view creation.");
        expect(r.stdout).toContain("[app]    Started forced Autosave for: 922995 X-Stand MILLING Drawing.");
        expect(r.stdout).toContain('[app]    MCP read start: {"queryType":"screenshot"}');
        expect(r.stdout).toContain("[app]    MCP end mcp_read_screenshot (success=true, duration=133ms)");
        expect(at(lines, /\[accore\] Command: _MTEXT$/)).toBeLessThan(at(lines, /\[accore\] Command: \*Cancel\*$/));
        expect(r.stdout).toContain("[accore] Specify first corner: 1,2");
        expect(r.stdout).toContain("[draw]   cmd will Start: MTEXT");
        expect(r.stdout).toContain("[draw]   cmd Finished: MTEXT Reason: 1");
        expect(r.stdout).not.toContain("Canvas Open");
        const hookTime = new Date("2026-12-10T17:25:43.623Z").toTimeString().slice(0, 8);
        expect(r.stdout).toContain(`${hookTime} [hook]   fusion-mcp-guard mcp__autodesk-fusion__fusion_mcp_execute deny use the client`);
        expect(r.stdout).toContain("[lock]   no lock");
        expect(r.stdout).toContain("[state]  idle");
        // the GETLASTERROR line has no timestamp of its own and takes the previous line's
        expect(lines[at(lines, /GETLASTERROR/)]?.slice(0, 8)).toBe(lines[at(lines, /success=false/)]?.slice(0, 8));
      }),
    ), 15_000);

  test("--since limits the backlog; payload lines are cut to 160 characters", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        appendLog(
          f,
          `${stamp()} E .1 first ERROR`,
          `${stamp()} E .1 second ERROR`,
          `${stamp()} E .1 third ERROR ${"x".repeat(500)}`,
          appLine.start("adsk.log('not from the kit');"),
        );
        const r = yield* runKit(CLIENT, ["--watch", "--since", "2", "--no-color"], watchEnv(f, 500));
        expect(r.code).toBe(0);
        expect(r.stdout).not.toContain("first ERROR");
        expect(r.stdout).not.toContain("second ERROR");
        expect(r.stdout).toContain("third ERROR xxx");
        expect(r.stdout).toContain("[app]    MCP execute start (no fusion-kit marker): script adsk.log('not from the kit');");
        const third = r.stdout.split("\n").find((l) => l.includes("third ERROR")) ?? "";
        expect(third.length).toBe("00:00:00 [app]    ".length + 160);
        expect(third.endsWith("…")).toBe(true);
      }),
    ), 15_000);

  test("--since needs a whole number", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const r = yield* runKit(CLIENT, ["--watch", "--since", "x"], watchEnv(f, 500));
        expect(r.code).toBe(2);
        expect(r.stderr).toContain("--since needs a whole number");
      }),
    ));

  test("follows appends, app log rotation, AcCore, drawing, hook log, lock transitions and busy state", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const newApp = join(f.logDir, "AppLogFile20261210T120000.log");
        const fake = fakeFusion(f);
        const actions = Effect.all([
          later(800, () => appendLog(f, appLine.start(tagged(RUN)))),
          later(1600, () => appendLog(f, appLine.end())),
          later(2000, () => appendFileSync(acCoreLog(f), "Command: _MTEXT\r\nSave: Success\r\n")),
          later(2200, () => appendFileSync(drawingLog(f), `${drawLine("Canvas Open")}\n${drawLine("cmd will Start: FD_LAYOUT")}\n`)),
          later(2400, () => appendFileSync(hookLog(f), `${new Date().toISOString()} fusion-mcp-guard mcp__autodesk-fusion__fusion_mcp_read allow idle\n`)),
          later(2800, () => writeLock(f, "running")),
          later(3400, () => writeLock(f, "possibly-running")),
          later(4000, () => unlinkSync(lockFile(f))),
          later(4400, () => {
            appendLog(f, `${stamp()} E .1 last line of the old log ERROR`);
            writeFileSync(newApp, `${stamp()} I .1 start\n${appLine.start(tagged(RUN2))}\n`);
            const t = new Date(Date.now() + 2000);
            utimesSync(newApp, t, t);
          }),
        ], { concurrency: "unbounded" });
        const [r] = yield* Effect.all([runKit(CLIENT, ["--watch", "--since", "0"], watchEnv(f, 6000, { FUSION_KIT_MCP_URL: fake.url })), actions], {
          concurrency: "unbounded",
        });
        fake.stop();
        const lines = r.stdout.trimEnd().split("\n");
        expect(r.code).toBe(0);
        expect(yield* fake.calls).toBe(0);
        expect(lines.every((l) => LINE.test(l))).toBe(true);
        const started = at(lines, new RegExp(`\\[app\\]    MCP execute start, fusion-kit run ${RUN}`));
        const busy = at(lines, /\[state\]  busy: 1 MCP execute call\(s\) started and not finished/);
        const ended = at(lines, /\[app\]    MCP end mcp_execute_script \(success=true, duration=5ms\)/);
        const idle = lines.findLastIndex((l) => l.endsWith("[state]  idle"));
        expect(at(lines, /\[state\]  idle$/)).toBeLessThan(started);
        expect(started).toBeLessThan(busy);
        expect(busy).toBeLessThan(ended);
        expect(ended).toBeLessThan(idle);
        expect(r.stdout).toContain("[accore] following AcCore20261210.log");
        expect(r.stdout).toContain("[accore] Command: _MTEXT");
        expect(r.stdout).toContain("[accore] Save: Success");
        expect(r.stdout).toContain("[draw]   cmd will Start: FD_LAYOUT");
        expect(r.stdout).not.toContain("Canvas Open");
        expect(r.stdout).toContain("[hook]   fusion-mcp-guard mcp__autodesk-fusion__fusion_mcp_read allow idle");
        const taken = at(lines, new RegExp(`\\[lock\\]   taken: run ${RUN2} pid ${process.pid} running \\(/x/probe.ts\\)`));
        const changed = at(lines, new RegExp(`\\[lock\\]   run ${RUN2}: running -> possibly-running`));
        const released = at(lines, new RegExp(`\\[lock\\]   released \\(run ${RUN2}\\)`));
        expect(taken).toBeGreaterThan(-1);
        expect(taken).toBeLessThan(changed);
        expect(changed).toBeLessThan(released);
        const oldLast = at(lines, /\[app\]    last line of the old log ERROR/);
        const rotated = at(lines, /\[app\]    following AppLogFile20261210T120000\.log/);
        const newStart = at(lines, new RegExp(`\\[app\\]    MCP execute start, fusion-kit run ${RUN2}`));
        expect(oldLast).toBeGreaterThan(-1);
        expect(oldLast).toBeLessThan(rotated);
        expect(rotated).toBeLessThan(newStart);
        expect(existsSync(lockFile(f))).toBe(false);
        expect(readFileSync(newApp, "utf8")).toContain(RUN2);
      }),
    ), 20_000);
});

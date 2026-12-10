import { describe, expect, test } from "bun:test";
import { Effect, Option } from "effect";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harmlessMtextEcho, logStamp, pendingAcCorePrompt, type EchoEvidence } from "../lib/state";
import { DEAD_PID, envFor, fakeFusion, fixture, runKit, type Fixture } from "./helpers";

const CLIENT = "cli/fusion.ts";
const CORNER = "Specify opposite corner [Height/Justify/Line spacing/Rotation/Style/Width/Columns]: 73.000000,199.021756";
const NOTE = `accore pending prompt: ${CORNER} (treated as harmless MTEXT echo: opt-in)`;

/** AcCore log as a successful Texts.add left it: _MTEXT, then the corner prompt as the last non-empty line. */
const acCoreText = (last = CORNER) =>
  `Command: _FD_LAYOUT \r\nCommand: \r\nCommand: _MTEXT \r\nCurrent text style:  "Standard"  Text height:  3.5  Annotative:  No\r\nSpecify first corner: 63.000000,204.021756 \r\n${last}\r\n\r\n\r\n`;

const drawLine = (what: string, pid = DEAD_PID) => `${logStamp(new Date())} I .${pid} ${what}`;
const finishedMtext = [drawLine("cmd will Start: MTEXT"), drawLine("Canvas Open"), drawLine("cmd Finished: MTEXT Reason: 1"), ""].join("\n");

const setup = (acCore: string, drawing: string): Fixture => {
  const f = fixture();
  writeFileSync(join(f.logDir, "AcCore20261210.log"), acCore);
  writeFileSync(join(f.logDir, "FusionDrawing.log"), drawing);
  return f;
};

const env = (f: Fixture, optIn: boolean, extra: Record<string, string> = {}) =>
  envFor(f, { FUSION_KIT_PROCS: "fusion,accore", FUSION_KIT_MTEXT_ECHO_OK: optIn ? "1" : "", ...extra });

const evidence = (over: Partial<EchoEvidence> = {}): EchoEvidence => ({
  prompt: pendingAcCorePrompt(acCoreText()),
  acCoreLog: acCoreText(),
  drawingLog: finishedMtext,
  drawingOpen: [],
  openExec: 0,
  openRead: 0,
  ...over,
});

const run = (eff: Effect.Effect<void>) => Effect.runPromise(eff);

describe("harmlessMtextEcho", () => {
  test("all conditions hold", () => {
    expect(harmlessMtextEcho(evidence())).toBe(true);
  });

  test("any failing condition keeps the prompt a busy reason", () => {
    expect(harmlessMtextEcho(evidence({ prompt: Option.some("Specify up vector: 0,0,1") }))).toBe(false);
    expect(harmlessMtextEcho(evidence({ acCoreLog: acCoreText().replace("_MTEXT", "_DIMLINEAR") }))).toBe(false);
    expect(harmlessMtextEcho(evidence({ drawingLog: drawLine("cmd will Start: MTEXT") }))).toBe(false);
    expect(harmlessMtextEcho(evidence({ drawingLog: `${finishedMtext}${drawLine("cmd will Start: MTEXT")}\n` }))).toBe(false);
    expect(harmlessMtextEcho(evidence({ drawingLog: finishedMtext.replace("Reason: 1", "Reason: 2") }))).toBe(false);
    expect(harmlessMtextEcho(evidence({ drawingLog: "" }))).toBe(false);
    expect(harmlessMtextEcho(evidence({ drawingOpen: [{ name: "FD_LAYOUT", ts: "20261210T113248", pid: process.pid }] }))).toBe(false);
    expect(harmlessMtextEcho(evidence({ openExec: 1 }))).toBe(false);
    expect(harmlessMtextEcho(evidence({ openRead: 1 }))).toBe(false);
  });
});

describe("MTEXT echo exemption (FUSION_KIT_MTEXT_ECHO_OK=1)", () => {
  test("opted in, harmless echo: --status idle with the note; send goes out with a warning", () =>
    run(
      Effect.gen(function* () {
        const f = setup(acCoreText(), finishedMtext);
        const status = yield* runKit(CLIENT, ["--status"], env(f, true));
        expect(status.code).toBe(0);
        expect(status.stdout).toContain(`pending prompt: ${CORNER} (treated as harmless MTEXT echo: opt-in)`);
        expect(status.stdout).toContain("mtext echo exemption: opted in");
        expect(status.stdout).toContain("busy: no (idle)");
        const watched = yield* runKit(CLIENT, ["--watch", "--since", "0"], env(f, true, { FUSION_KIT_WATCH_MS: "500", FUSION_KIT_WATCH_POLL_MS: "200" }));
        expect(watched.stdout).toContain(`[state]  idle; ${NOTE}`);
        const script = join(f.dir, "text.ts");
        writeFileSync(script, "import { adsk } from '@adsk/fusion';\nadsk.log('t');\n");
        const fake = fakeFusion(f);
        const sent = yield* runKit(CLIENT, [script], env(f, true, { FUSION_KIT_MCP_URL: fake.url }));
        fake.stop();
        expect(sent.code).toBe(0);
        expect(yield* fake.calls).toBe(1);
        expect(sent.stderr.split("\n").filter((l) => l.startsWith("fusion-kit warning: sending with"))).toEqual([
          `fusion-kit warning: sending with ${NOTE}; after a text add, save and check the AcCore log shows "Save: Success"`,
        ]);
        expect(existsSync(join(f.stateDir, "fusion.lock"))).toBe(false);
      }),
    ), 15_000);

  test("opted out: the same echo is busy and the client refuses", () =>
    run(
      Effect.gen(function* () {
        const f = setup(acCoreText(), finishedMtext);
        const status = yield* runKit(CLIENT, ["--status"], env(f, false));
        expect(status.code).toBe(3);
        expect(status.stdout).toContain("mtext echo exemption: off (strict)");
        expect(status.stdout).not.toContain("treated as harmless");
        expect(status.stdout).toContain(`busy: AcCore is waiting at a prompt: "${CORNER}"`);
        const script = join(f.dir, "text.ts");
        writeFileSync(script, "adsk.log('t');\n");
        const fake = fakeFusion(f);
        const sent = yield* runKit(CLIENT, [script], env(f, false, { FUSION_KIT_MCP_URL: fake.url }));
        fake.stop();
        expect(sent.code).toBe(3);
        expect(sent.stderr).toContain("AcCore is waiting at a prompt");
        expect(sent.stderr).not.toContain("fusion-kit warning");
        expect(yield* fake.calls).toBe(0);
      }),
    ), 15_000);

  test("opted in, MTEXT not finished in FusionDrawing.log: busy", () =>
    run(
      Effect.gen(function* () {
        const f = setup(acCoreText(), `${drawLine("cmd will Start: MTEXT")}\n${drawLine("Canvas Open")}\n`);
        const status = yield* runKit(CLIENT, ["--status"], env(f, true));
        expect(status.code).toBe(3);
        expect(status.stdout).not.toContain("treated as harmless");
        expect(status.stdout).toContain(`busy: AcCore is waiting at a prompt: "${CORNER}"`);
      }),
    ));

  test("opted in, other prompt (Specify up vector): busy", () =>
    run(
      Effect.gen(function* () {
        const f = setup(acCoreText("Specify up vector <0,0,1>:"), finishedMtext);
        const status = yield* runKit(CLIENT, ["--status"], env(f, true));
        expect(status.code).toBe(3);
        expect(status.stdout).not.toContain("treated as harmless");
        expect(status.stdout).toContain('busy: AcCore is waiting at a prompt: "Specify up vector <0,0,1>:"');
      }),
    ));
});

describe("cancelled AcCore prompt", () => {
  test("strict: a prompt ending in *Cancel* is not busy; the bare prompt is", () =>
    run(
      Effect.gen(function* () {
        const rotate = "Command: _FD_ROTATE\r\nSelect objects: _P 1 found\r\n\r\nSelect objects: \r\nSpecify base point: \r\n";
        const cancelled = yield* runKit(CLIENT, ["--status"], env(setup(`${rotate}Specify base point: *Cancel*\r\n\r\n`, ""), false));
        expect(cancelled.code).toBe(0);
        expect(cancelled.stdout).toContain("pending prompt: (none)");
        expect(cancelled.stdout).toContain("busy: no (idle)");
        const pending = yield* runKit(CLIENT, ["--status"], env(setup(rotate, ""), false));
        expect(pending.code).toBe(3);
        expect(pending.stdout).toContain('busy: AcCore is waiting at a prompt: "Specify base point:"');
      }),
    ), 15_000);
});

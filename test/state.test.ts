import { describe, expect, test } from "bun:test";
import { Option } from "effect";
import { markerWarnings, tagScript } from "../lib/marker";
import { openCounts, openDrawingCommands, pendingAcCorePrompt, scanAppLog, traceRun } from "../lib/state";
import { appLine } from "./helpers";

const RUN = "11111111-2222-4333-8444-555555555555";
const OTHER = "99999999-2222-4333-8444-555555555555";

describe("AppLogFile scan", () => {
  test("balanced log is idle; unmatched start is open", () => {
    const balanced = [appLine.start("x"), appLine.end(), appLine.readStart(), appLine.readEnd(), "20261210T130000 I .1 unrelated"].join("\n");
    expect(openCounts(scanAppLog(balanced))).toEqual({ exec: 0, read: 0 });
    expect(openCounts(scanAppLog(`${balanced}\n${appLine.start("y")}`))).toEqual({ exec: 1, read: 0 });
    expect(openCounts(scanAppLog(`${balanced}\n${appLine.readStart()}`))).toEqual({ exec: 0, read: 1 });
  });

  test("nested call finishing first does not mark the outer run finished", () => {
    const log = [appLine.start(`// fusion-kit run ${RUN}\nfoo`), appLine.start("nested"), appLine.end()].join("\n");
    const trace = traceRun(scanAppLog(log), RUN);
    expect(Option.isSome(trace)).toBe(true);
    expect(Option.isNone(Option.getOrThrow(trace).finished)).toBe(true);
    expect(openCounts(scanAppLog(log)).exec).toBe(1);
  });

  test("run finishes after the nested call and its own end", () => {
    const log = [appLine.start(`// fusion-kit run ${RUN}\nfoo`), appLine.start("nested"), appLine.end(), appLine.end("success=false, duration=4311ms, reason=UnknownError")].join("\n");
    const finished = Option.getOrThrow(Option.getOrThrow(traceRun(scanAppLog(log), RUN)).finished);
    expect(finished.detail).toContain("success=false");
  });

  test("unknown run id is not traced", () => {
    expect(Option.isNone(traceRun(scanAppLog(appLine.start("x")), RUN))).toBe(true);
  });
});

describe("FusionDrawing.log", () => {
  test("start without finish is open; pairs cancel by name", () => {
    const log = [
      "20261210T113248 I .42191 cmd will Start: FD_LAYOUT",
      "20261210T113248 I .42191 cmd Finished: FD_LAYOUT Reason: 1",
      "20261210T113248 I .42191 cmd will Start: MTEXT",
      "20261210T113248 I .42191 Canvas Open",
    ].join("\n");
    expect(openDrawingCommands(log)).toEqual([{ name: "MTEXT", ts: "20261210T113248", pid: 42191 }]);
    expect(openDrawingCommands(`${log}\n20261210T113908 I .42191 cmd Finished: MTEXT Reason: 1`)).toEqual([]);
  });
});

describe("AcCore log", () => {
  test("pending prompt only when the last line is a prompt", () => {
    expect(pendingAcCorePrompt("Command: _DIMRADIUS\r\nCommand: Specify opposite corner\r\n  \r\n")).toEqual(Option.some("Specify opposite corner"));
    expect(pendingAcCorePrompt("Command: Specify opposite corner\r\nCommand: \r\n")).toEqual(Option.none());
    expect(pendingAcCorePrompt("Save: Success\r\n*Cancel*\r\n")).toEqual(Option.none());
    expect(pendingAcCorePrompt("Select option [Representation/Hidden lines/Scale/Visibility/eXit] <eXit>")).toEqual(
      Option.some("Select option [Representation/Hidden lines/Scale/Visibility/eXit] <eXit>"),
    );
  });

  test("a prompt cancelled on the same line is not pending", () => {
    const rotate = "Command: _FD_ROTATE\r\nSelect objects: _P 1 found\r\n\r\nSelect objects: \r\nSpecify base point: \r\n";
    expect(pendingAcCorePrompt(rotate)).toEqual(Option.some("Specify base point:"));
    expect(pendingAcCorePrompt(`${rotate}Specify base point: *Cancel*\r\n\r\n`)).toEqual(Option.none());
    expect(pendingAcCorePrompt("Select option [Representation/Orientation/Hidden lines/Scale/Visibility/Move/eXit] <eXit>: *Cancel*\r\n")).toEqual(
      Option.none(),
    );
  });

  test("MTEXT corner prompt with its typed corner stays pending", () => {
    const corner = "Specify opposite corner [Height/Justify/Line spacing/Rotation/Style/Width/Columns]: 101.875000,83.200000";
    expect(pendingAcCorePrompt(`Command: _MTEXT\r\nSpecify first corner: 30.000000,60.000000 \r\n${corner}\r\n\r\n`)).toEqual(Option.some(corner));
  });
});

describe("run marker", () => {
  test("adsk script gets comment, START after imports, DONE at end", () => {
    const script = "import { adsk } from '@adsk/fusion';\nconst app = adsk.core.Application.get();\nadsk.log(app.activeDocument.name);";
    const t = tagScript(script, RUN);
    const lines = t.text.split("\n");
    expect(t.markers).toBe(true);
    expect(lines[0]).toBe(`// fusion-kit run ${RUN}`);
    expect(lines[1]).toBe("import { adsk } from '@adsk/fusion';");
    expect(lines[2]).toBe(`adsk.log("RUN ${RUN} START");`);
    expect(lines.at(-1)).toBe(`adsk.log("RUN ${RUN} DONE");`);
  });

  test("multi-line import: START goes after its closing line", () => {
    const script = "import {\n  adsk,\n} from '@adsk/fusion';\nadsk.log('x');";
    const lines = tagScript(script, RUN).text.split("\n");
    expect(lines[4]).toBe(`adsk.log("RUN ${RUN} START");`);
  });

  test("script without adsk import gets only the comment", () => {
    const t = tagScript("const x = 1;", RUN);
    expect(t).toEqual({ text: `// fusion-kit run ${RUN}\nconst x = 1;`, markers: false });
  });

  test("warnings: foreign run output, missing markers", () => {
    expect(markerWarnings(`RUN ${RUN} START\nok\nRUN ${RUN} DONE`, RUN, true, false)).toEqual([]);
    expect(markerWarnings(`RUN ${OTHER} DONE\nRUN ${RUN} START\nRUN ${RUN} DONE`, RUN, true, false)[0]).toContain(OTHER);
    expect(markerWarnings(`RUN ${RUN} START\nboom`, RUN, true, true)).toEqual([]);
    expect(markerWarnings(`RUN ${RUN} START`, RUN, true, false)[0]).toContain("done marker");
  });
});

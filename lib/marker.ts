import { Array as A, Option, pipe } from "effect";

const IMPORT_END = /^\s*(import\s+['"][^'"]+['"]|.*\bfrom\s+['"][^'"]+['"])\s*;?\s*$/;
const ADSK_IMPORT = /import\s*\{[^}]*\badsk\b[^}]*\}\s*from\s*['"]@adsk\/fusion['"]/;

/**
 * Tags a script with its run id. The first-line comment lands in Fusion's AppLogFile (Fusion logs the script text),
 * which ties a logged start/finish to this run. When the script imports `adsk`, it also logs `RUN <id> START` after
 * the imports and `RUN <id> DONE` at the end, so the response shows whether the script ran to its last line.
 */
export const tagScript = (script: string, runId: string): { readonly text: string; readonly markers: boolean } => {
  const lines = script.split("\n");
  const markers = ADSK_IMPORT.test(script);
  const insertAt = pipe(
    A.findLastIndex(lines, (l) => IMPORT_END.test(l)),
    Option.map((i) => i + 1),
    Option.getOrElse(() => 0),
  );
  const body = markers
    ? [...A.take(lines, insertAt), `adsk.log("RUN ${runId} START");`, ...A.drop(lines, insertAt), "", `adsk.log("RUN ${runId} DONE");`]
    : lines;
  return { text: [`// fusion-kit run ${runId}`, ...body].join("\n"), markers };
};

/** Problems the run markers reveal in a response: foreign output, or our markers missing. */
export const markerWarnings = (out: string, runId: string, markers: boolean, isError: boolean): ReadonlyArray<string> =>
  A.getSomes([
    pipe(
      A.dedupe(A.filterMap(Array.from(out.matchAll(/RUN ([0-9a-f-]{36}) (?:START|DONE)/g)), (m) => Option.fromNullable(m[1]))),
      A.filter((id) => id !== runId),
      Option.liftPredicate((ids: ReadonlyArray<string>) => ids.length > 0),
      Option.map((ids) => `response contains output of other run(s) ${ids.join(", ")}: an earlier script kept running after its client gave up`),
    ),
    markers && !out.includes(`RUN ${runId} START`) ? Option.some(`start marker of run ${runId} missing from the response`) : Option.none(),
    markers && !isError && !out.includes(`RUN ${runId} DONE`)
      ? Option.some(`done marker of run ${runId} missing although no error was reported`)
      : Option.none(),
  ]);

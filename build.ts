/**
 * Bundles each entry point with its `effect` dependency into one file, the files hooks.json and the skill run.
 * Why: README.md, "How the scripts find effect". Run `bun run build` after any change under cli/, lib/ or hooks/.
 */
import { Array as A, Data, Effect, Option, pipe } from "effect";
import { rename, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

/** `Bun.build` failed or produced no output. */
export class BuildFailed extends Data.TaggedError("BuildFailed")<{ readonly cause: unknown }> {}

/** Entry point (source) and the bundle it becomes, both relative to the plugin root. */
export const TARGETS: ReadonlyArray<{ readonly entry: string; readonly out: string }> = [
  { entry: "cli/fusion.ts", out: "skills/fusion/scripts/fusion.js" },
  { entry: "hooks/fusion-mcp-guard.ts", out: "dist/fusion-mcp-guard.js" },
  { entry: "hooks/computer-use-guard.ts", out: "dist/computer-use-guard.js" },
];

const root = import.meta.dir;

/** Bun labels each bundled module with its path relative to the process cwd; relabel it relative to the plugin root. */
const pluginRelativePaths = (text: string): string =>
  pipe(relative(process.cwd(), root), (prefix) => (prefix === "" ? text : text.replaceAll(`\n// ${prefix}/`, "\n// ")));

/** The bundle text for one entry point. */
export const bundle = (entry: string): Effect.Effect<string, BuildFailed> =>
  pipe(
    Effect.tryPromise({
      try: () => Bun.build({ entrypoints: [join(root, entry)], target: "bun" }),
      catch: (cause) => new BuildFailed({ cause }),
    }),
    Effect.flatMap((r) =>
      pipe(
        A.head(r.outputs),
        Option.filter(() => r.success),
        Option.match({
          onNone: () => Effect.fail(new BuildFailed({ cause: r.logs })),
          onSome: (out) => Effect.tryPromise({ try: () => out.text(), catch: (cause) => new BuildFailed({ cause }) }),
        }),
      ),
    ),
    Effect.map(pluginRelativePaths),
  );

/** Writes `text` to a sibling temp file and renames it over `path`, so a running hook never reads half a bundle. */
const writeAtomic = (path: string, text: string): Effect.Effect<void, BuildFailed> =>
  pipe(
    Effect.tryPromise({ try: () => writeFile(`${path}.tmp-${process.pid}`, text), catch: (cause) => new BuildFailed({ cause }) }),
    Effect.zipRight(Effect.tryPromise({ try: () => rename(`${path}.tmp-${process.pid}`, path), catch: (cause) => new BuildFailed({ cause }) })),
  );

if (import.meta.main) {
  Effect.runPromise(
    pipe(
      Effect.forEach(TARGETS, (t) => pipe(bundle(t.entry), Effect.flatMap((text) => writeAtomic(join(root, t.out), text)))),
      Effect.tapBoth({
        onFailure: (e) => Effect.sync(() => console.error(`build failed: ${String(e.cause)}`)),
        onSuccess: () => Effect.sync(() => console.log(A.join(A.map(TARGETS, (t) => `${t.entry} -> ${t.out}`), "\n"))),
      }),
      Effect.catchAll(() => Effect.sync(() => process.exit(1))),
    ),
  );
}

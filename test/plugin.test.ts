import { describe, expect, test } from "bun:test";
import { Array as A, Effect, Option, Schema, pipe } from "effect";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";
import { TARGETS, bundle } from "../build";
import { envFor, fakeFusion, fixture, kit, runCmd, runKit, tempRoot, type Fixture } from "./helpers";

const CLIENT = "cli/fusion.ts";
const FUSION_HOOK = "hooks/fusion-mcp-guard.ts";

const run = (eff: Effect.Effect<void>) => Effect.runPromise(eff);

const writeScript = (f: Fixture): string => {
  const p = join(f.dir, "probe.ts");
  writeFileSync(p, "import { adsk } from '@adsk/fusion';\nadsk.log('hello');\n");
  return p;
};

/** Fixture env without FUSION_KIT_STATE_DIR and with HOME inside the fixture, so the default state dir is used. */
const defaultStateEnv = (f: Fixture, extra: Record<string, string> = {}): Record<string, string> =>
  pipe(
    Object.entries(envFor(f, { HOME: join(f.dir, "home"), ...extra })),
    A.filter(([k]) => k !== "FUSION_KIT_STATE_DIR"),
    Object.fromEntries,
  );

const hookPayload = (tool: string): string => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: {}, cwd: "/x", session_id: "s" });

const denyReason = (stdout: string): Option.Option<string> =>
  pipe(
    Option.some(stdout.trim()),
    Option.filter((s) => s !== ""),
    Option.map((s) => JSON.parse(s).hookSpecificOutput?.permissionDecisionReason ?? ""),
  );

describe("per-machine state dir", () => {
  test("default is ~/Library/Caches/fusion-kit, created on first use (hook audit log)", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const dir = join(f.dir, "home", "Library", "Caches", "fusion-kit");
        expect(existsSync(dir)).toBe(false);
        yield* runKit(FUSION_HOOK, [], defaultStateEnv(f), hookPayload("mcp__autodesk-fusion__fusion_mcp_execute"));
        expect(readFileSync(join(dir, "fusion-kit-hooks.log"), "utf8")).toContain("fusion_mcp_execute deny");
        const status = yield* runKit(CLIENT, ["--status"], defaultStateEnv(f));
        expect(status.stdout).toContain(`state dir: ${dir}`);
      }),
    ));

  test("the client creates the default state dir and takes its lock there", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const lock = join(f.dir, "home", "Library", "Caches", "fusion-kit", "fusion.lock");
        const seen = { lock: false };
        const fake = fakeFusion(f, 0, () => {
          seen.lock = existsSync(lock);
        });
        const r = yield* runKit(CLIENT, [writeScript(f)], defaultStateEnv(f, { FUSION_KIT_MCP_URL: fake.url }));
        fake.stop();
        expect(r.code).toBe(0);
        expect(seen.lock).toBe(true);
        expect(existsSync(lock)).toBe(false);
      }),
    ));

  test("FUSION_KIT_STATE_DIR overrides the default", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const r = yield* runKit(CLIENT, ["--status"], envFor(f));
        expect(r.stdout).toContain(`state dir: ${f.stateDir}`);
      }),
    ));
});

// ---------------------------------------------------------------- bundles

const HookCommands = Schema.Struct({
  hooks: Schema.Struct({
    PreToolUse: Schema.Array(Schema.Struct({ matcher: Schema.String, hooks: Schema.Array(Schema.Struct({ type: Schema.String, command: Schema.String })) })),
  }),
});

const hookCommands = (root: string): ReadonlyArray<{ readonly matcher: string; readonly command: string }> =>
  pipe(
    Schema.decodeUnknownSync(Schema.parseJson(HookCommands))(readFileSync(join(root, "hooks", "hooks.json"), "utf8")).hooks.PreToolUse,
    A.flatMap((m) => A.map(m.hooks, (h) => ({ matcher: m.matcher, command: h.command }))),
  );

/** Module specifiers a bundle imports. */
const importsOf = (text: string): ReadonlyArray<string> =>
  A.dedupe(A.filterMap(Array.from(text.matchAll(/^\s*import\b[^;]*?\bfrom\s*["']([^"']+)["']|\brequire\(["']([^"']+)["']\)/gm)), (m) => Option.fromNullable(m[1] ?? m[2])));

const isBuiltin = (spec: string): boolean => spec.startsWith("node:") || spec.startsWith("bun") || builtinModules.includes(spec);

/**
 * The plugin as Claude Code copies it into its cache: everything but node_modules (and git, the tests' scratch).
 * The copy sits under the repo, so `effect` stays resolvable from the repo's node_modules; "bundles import only runtime built-ins" is the check that the bundles need none.
 */
const cacheCopy = (): string => {
  mkdirSync(tempRoot, { recursive: true });
  const root = join(mkdtempSync(join(tempRoot, "cache-")), "fusion-kit");
  readdirSync(kit)
    .filter((name) => !["node_modules", ".temp", ".git"].includes(name))
    .forEach((name) => cpSync(join(kit, name), join(root, name), { recursive: true }));
  return root;
};

describe("bundles", () => {
  test.each(TARGETS.map((t) => [t.entry, t.out] as const))("%s -> %s is up to date (run `bun run build`)", (entry, out) =>
    run(
      Effect.gen(function* () {
        const built = yield* Effect.orDie(bundle(entry));
        expect(readFileSync(join(kit, out), "utf8") === built).toBe(true);
      }),
    ),
  );

  test("bundles import only runtime built-ins", () => {
    const foreign = A.flatMap(TARGETS, (t) => A.filter(importsOf(readFileSync(join(kit, t.out), "utf8")), (s) => !isBuiltin(s)));
    expect(foreign).toEqual([]);
  });

  test("hooks.json runs the bundles through ${CLAUDE_PLUGIN_ROOT}", () => {
    const cmds = hookCommands(kit);
    expect(A.map(cmds, (c) => c.matcher)).toEqual(["mcp__autodesk-fusion__.*", "mcp__computer-use__.*"]);
    expect(A.map(cmds, (c) => c.command.split(" || ")[0])).toEqual([
      'bun "${CLAUDE_PLUGIN_ROOT}/dist/fusion-mcp-guard.js"',
      'bun "${CLAUDE_PLUGIN_ROOT}/dist/computer-use-guard.js"',
    ]);
  });

  test("a hook that cannot start blocks the call (exit 2) instead of letting it through", () =>
    run(
      Effect.gen(function* () {
        const f = fixture();
        const results = yield* Effect.forEach(hookCommands(kit), (c) =>
          runCmd(["/bin/sh", "-c", c.command], envFor(f, { CLAUDE_PLUGIN_ROOT: kit, PATH: "/usr/bin:/bin" }), hookPayload("mcp__autodesk-fusion__fusion_mcp_read")),
        );
        A.forEach(results, (r) => {
          expect(r.code).toBe(2);
          expect(r.stderr).toContain("fusion-kit guard could not run");
        });
      }),
    ));

  test("a copy without node_modules runs --status, a script and both hooks", () =>
    run(
      Effect.gen(function* () {
        const root = cacheCopy();
        expect(existsSync(join(root, "node_modules"))).toBe(false);
        const f = fixture();
        const client = join(root, "skills", "fusion", "scripts", "fusion.js");
        const status = yield* runCmd(["bun", client, "--status"], envFor(f));
        expect(status.code).toBe(0);
        expect(status.stdout).toContain("busy: no (idle)");
        const fake = fakeFusion(f);
        const send = yield* runCmd(["bun", client, writeScript(f)], envFor(f, { FUSION_KIT_MCP_URL: fake.url }));
        fake.stop();
        expect(send.code).toBe(0);
        expect(send.stdout).toMatch(/RUN [0-9a-f-]{36} DONE/);
        const [fusionHook, cuHook] = A.map(hookCommands(root), (c) => c.command);
        const env = envFor(f, { CLAUDE_PLUGIN_ROOT: root, FUSION_KIT_FRONTMOST: "Firefox org.mozilla.firefox" });
        const exec = yield* runCmd(["sh", "-c", fusionHook ?? "false"], env, hookPayload("mcp__autodesk-fusion__fusion_mcp_execute"));
        expect(exec.code).toBe(0);
        expect(Option.getOrElse(denyReason(exec.stdout), () => "")).toContain(`bun ${client} <script.ts>`);
        const read = yield* runCmd(["sh", "-c", fusionHook ?? "false"], env, hookPayload("mcp__autodesk-fusion__fusion_mcp_read"));
        expect([read.code, read.stdout]).toEqual([0, ""]);
        const cu = yield* runCmd(["sh", "-c", cuHook ?? "false"], env, hookPayload("mcp__computer-use__list_apps"));
        expect([cu.code, cu.stdout]).toEqual([0, ""]);
        expect(readFileSync(join(f.stateDir, "fusion-kit-hooks.log"), "utf8").split("\n").filter((l) => l !== "")).toHaveLength(3);
      }),
    ), 30_000);
});

import { Effect, Ref } from "effect";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { logStamp } from "../lib/state";

export const kit = resolve(import.meta.dir, "..");
export const tempRoot = resolve(kit, ".temp", "test");

/** A pid that does not exist on this machine. */
export const DEAD_PID = 999_999;

const stamp = () => logStamp(new Date());

/** AppLogFile lines in the format Fusion 2707.1.23 writes. */
export const appLine = {
  start: (script: string) =>
    `${stamp()} I .42613225 MCP:Execute.cpp:70: executeExecuteOperation called with payload: ${JSON.stringify({ featureType: "script", object: { language: "typescript", script } })}`,
  end: (detail = "success=true, duration=5ms") => `${stamp()} D .42613225 MCP:MCPAnalytics.cpp:319: MCPAnalytics tracked: mcp_execute_script (${detail})`,
  readStart: () => `${stamp()} I .42613225 MCP:Read.cpp:105: executeReadOperation called with payload: {"queryType":"screenshot"}`,
  readEnd: () => `${stamp()} D .42613225 MCP:MCPAnalytics.cpp:319: MCPAnalytics tracked: mcp_read_screenshot (success=true, duration=133ms)`,
};

export type Fixture = { readonly dir: string; readonly stateDir: string; readonly logDir: string; readonly appLog: string };

/** Fresh state dir + Fusion logs dir with an empty AppLogFile, under the project's .temp/. */
export const fixture = (): Fixture => {
  mkdirSync(tempRoot, { recursive: true });
  const dir = mkdtempSync(join(tempRoot, "case-"));
  const stateDir = join(dir, "state");
  const logDir = join(dir, "logs");
  mkdirSync(stateDir);
  mkdirSync(logDir);
  const appLog = join(logDir, "AppLogFile20261210T090000.log");
  writeFileSync(appLog, "20261210T090000 I .1 start\n");
  return { dir, stateDir, logDir, appLog };
};

export const appendLog = (f: Fixture, ...lines: ReadonlyArray<string>): void => appendFileSync(f.appLog, lines.map((l) => `${l}\n`).join(""));

export type FakeFusion = { readonly url: string; readonly calls: Effect.Effect<number>; readonly stop: () => void };

/**
 * Fake Fusion MCP server. tools/call logs a start line (with the script) to the fixture's AppLogFile, waits `delayMs`,
 * logs the completion line and answers with the script's adsk.log("RUN …") marker lines as text.
 * `onCall` runs with the received script right after the start line is logged.
 */
export const fakeFusion = (f: Fixture, delayMs = 0, onCall: (script: string) => void = () => undefined): FakeFusion => {
  const calls = Effect.runSync(Ref.make(0));
  const server = Bun.serve({
    port: 0,
    fetch: (req) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const body: unknown = yield* Effect.promise(() => req.json());
          const method = typeof body === "object" && body !== null && "method" in body ? String(body.method) : "";
          const script =
            typeof body === "object" && body !== null && "params" in body
              ? String(JSON.stringify(body.params).match(/"script":("(?:[^"\\]|\\.)*")/)?.[1] ?? '""')
              : '""';
          const text: string = JSON.parse(script);
          yield* method === "tools/call" ? Ref.update(calls, (n) => n + 1) : Effect.void;
          yield* method === "tools/call" ? Effect.sync(() => appendLog(f, appLine.start(text))) : Effect.void;
          yield* method === "tools/call" ? Effect.sync(() => onCall(text)) : Effect.void;
          yield* method === "tools/call" ? Effect.sleep(delayMs) : Effect.void;
          yield* method === "tools/call" ? Effect.sync(() => appendLog(f, appLine.end())) : Effect.void;
          const logged = Array.from(text.matchAll(/adsk\.log\("(RUN [^"]+)"\)/g), (m) => m[1]).join("\n");
          return method === "notifications/initialized"
            ? new Response(null, { status: 202 })
            : Response.json(
                method === "initialize"
                  ? { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: {} } }
                  : { jsonrpc: "2.0", id: 2, result: { content: [{ type: "text", text: JSON.stringify({ message: logged, error: "" }) }] } },
                { headers: { "mcp-session-id": "fake-session" } },
              );
        }),
      ),
  });
  return { url: `http://127.0.0.1:${server.port}/mcp`, calls: Ref.get(calls), stop: () => server.stop(true) };
};

export type Run = { readonly code: number; readonly stdout: string; readonly stderr: string };

/** Runs a kit script (client or hook) with fixture env; `stdin` is piped in when given. */
export const runKit = (
  rel: string,
  argv: ReadonlyArray<string>,
  env: Record<string, string>,
  stdin?: string,
  onStart?: (proc: { readonly kill: (sig: NodeJS.Signals) => void }) => void,
): Effect.Effect<Run> => runCmd(["bun", join(kit, rel), ...argv], env, stdin, onStart);

/** Runs a command line with fixture env in the env's CLAUDE_PROJECT_DIR, else the kit dir. */
export const runCmd = (
  cmd: ReadonlyArray<string>,
  env: Record<string, string>,
  stdin?: string,
  onStart?: (proc: { readonly kill: (sig: NodeJS.Signals) => void }) => void,
): Effect.Effect<Run> =>
  Effect.gen(function* () {
    const proc = yield* Effect.sync(() =>
      Bun.spawn([...cmd], {
        cwd: env.CLAUDE_PROJECT_DIR ?? kit,
        env: { ...process.env, ...env },
        stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    yield* Effect.sync(() => onStart?.({ kill: (sig) => proc.kill(sig) }));
    const [stdout, stderr, code] = yield* Effect.all(
      [Effect.promise(() => new Response(proc.stdout).text()), Effect.promise(() => new Response(proc.stderr).text()), Effect.promise(() => proc.exited)],
      { concurrency: "unbounded" },
    );
    return { code, stdout, stderr };
  });

/** Env pointing every path the kit reads at the fixture: state dir, Fusion logs, project dir. */
export const envFor = (f: Fixture, extra: Record<string, string> = {}): Record<string, string> => ({
  CLAUDE_PROJECT_DIR: f.dir,
  FUSION_KIT_STATE_DIR: f.stateDir,
  FUSION_KIT_LOG_DIR: f.logDir,
  FUSION_KIT_PROCS: "fusion",
  FUSION_KIT_MCP_URL: "http://127.0.0.1:1/mcp",
  ...extra,
});

/**
 * Guarded client for Autodesk Fusion's local MCP server.
 *
 * Shipped as the bundle skills/fusion/scripts/fusion.js (build.ts); same arguments from source.
 *
 *   fusion.ts <script.ts> [--ro] [--timeout <sec>]   run a TypeScript Fusion script
 *   fusion.ts --tool <name> '<json args>' [--timeout <sec>]
 *   fusion.ts --status       lock + busy state from Fusion's logs (no MCP call)
 *   fusion.ts --clear-lock   remove a lock the logs prove is finished
 *   fusion.ts --recover-prompt [--timeout <sec>]   end the active command when the only busy
 *                                                  sign is a pending AcCore prompt; never runs automatically
 *   fusion.ts --watch [--since <n>] [--no-color]   follow Fusion's logs, the hook log, the lock and the
 *                                                  busy state until Ctrl-C (read-only; for a user in a terminal)
 *
 * FUSION_KIT_MTEXT_ECHO_OK=1 (opt-in): a leftover MTEXT corner prompt after a finished MTEXT is not a busy reason.
 *
 * Exit codes: 0 ok, 1 script/tool error (response received), 2 usage, 3 refused (busy or locked),
 * 4 Fusion not running, 5 no response (run may still be going; lock kept), 6 --recover-prompt sent but the AcCore
 * prompt did not clear, 129/130/143 killed (lock kept).
 */
import { Array as A, Console, Duration, Effect, Either, Option, Schema, pipe } from "effect";
import pluginManifest from "../.claude-plugin/plugin.json";
import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { FsError, McpNoResponse, McpSetupError, Refused } from "../lib/errors";
import { watch } from "../lib/watch";
import { markerWarnings, tagScript } from "../lib/marker";
import { RECOVER_SCRIPT, recoverBlockers } from "../lib/recover";
import {
  clientCommand,
  createLock,
  ensureStateDir,
  describeStatus,
  judgeLock,
  lockPath,
  logStamp,
  markPossiblyRunningSync,
  mtextEchoNote,
  readLock,
  readStatus,
  removeLock,
  stateDir,
  writeLock,
  type Lock,
  type Status,
} from "../lib/state";

const MCP_URL = process.env.FUSION_KIT_MCP_URL ?? "http://127.0.0.1:27182/mcp";
const DEFAULT_TIMEOUT_SEC = Number(process.env.FUSION_KIT_TIMEOUT_SEC ?? 900);
const HEADERS = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
const RECOVER_TIMEOUT_SEC = 60;
const RECOVER_WAIT_SEC = Number(process.env.FUSION_KIT_RECOVER_WAIT_SEC ?? 10);
const RECOVER_POLL_MS = 500;
const EXIT_STILL_STUCK = 6;
const WATCH_SINCE = 10;
/** Test-only: --watch stops after this many ms. */
const WATCH_STOP_AFTER = pipe(
  Option.fromNullable(process.env.FUSION_KIT_WATCH_MS),
  Option.map(Number),
  Option.filter((ms) => Number.isFinite(ms) && ms > 0),
  Option.map(Duration.millis),
);

// ---------------------------------------------------------------- arguments

type Cmd =
  | { readonly _tag: "Status" }
  | { readonly _tag: "ClearLock" }
  | { readonly _tag: "RecoverPrompt"; readonly timeoutSec: number }
  | { readonly _tag: "Watch"; readonly since: number; readonly color: boolean }
  | { readonly _tag: "Script"; readonly path: string; readonly readOnly: boolean; readonly timeoutSec: number }
  | { readonly _tag: "Tool"; readonly name: string; readonly json: string; readonly timeoutSec: number };

const usage =
  "usage: fusion.ts <script.ts> [--ro] [--timeout <sec>] | --tool <name> '<json>' [--timeout <sec>] | --status | --clear-lock | --recover-prompt [--timeout <sec>] | --watch [--since <n>] [--no-color]";

const flagValue = (argv: ReadonlyArray<string>, flag: string): Option.Option<string> =>
  pipe(A.findFirstIndex(argv, (a) => a === flag), Option.flatMap((i) => A.get(argv, i + 1)));

const parseArgs = (argv: ReadonlyArray<string>): Effect.Effect<Cmd, Refused> => {
  const timeoutSec = pipe(flagValue(argv, "--timeout"), Option.map(Number), Option.getOrElse(() => DEFAULT_TIMEOUT_SEC));
  const positional = A.filter(argv, (a, i) => !a.startsWith("--") && argv[i - 1] !== "--timeout");
  const bad = (why: string) => Effect.fail(new Refused({ message: `${why}\n${usage}`, exitCode: 2 }));
  const since = pipe(flagValue(argv, "--since"), Option.map(Number), Option.getOrElse(() => WATCH_SINCE));
  return !Number.isFinite(timeoutSec) || timeoutSec <= 0
    ? bad("--timeout needs a positive number of seconds")
    : argv.includes("--watch")
      ? !Number.isInteger(since) || since < 0
        ? bad("--since needs a whole number of lines (0 or more)")
        : Effect.succeed({
            _tag: "Watch",
            since,
            color: process.stdout.isTTY === true && !argv.includes("--no-color") && process.env.NO_COLOR === undefined,
          })
    : argv.includes("--status")
      ? Effect.succeed({ _tag: "Status" })
      : argv.includes("--clear-lock")
        ? Effect.succeed({ _tag: "ClearLock" })
        : argv.includes("--recover-prompt")
          ? Effect.succeed({
              _tag: "RecoverPrompt",
              timeoutSec: pipe(flagValue(argv, "--timeout"), Option.map(Number), Option.getOrElse(() => RECOVER_TIMEOUT_SEC)),
            })
          : argv.includes("--py")
            ? bad("Python is not supported: write Fusion scripts in TypeScript")
            : argv.includes("--tool")
              ? pipe(
                  flagValue(argv, "--tool"),
                  Option.filter((name) => !name.startsWith("--")),
                  Option.match({
                    onNone: () => bad("--tool needs a tool name"),
                    onSome: (name) =>
                      Effect.succeed({ _tag: "Tool", name, json: Option.getOrElse(flagValue(argv, name), () => "{}"), timeoutSec }),
                  }),
                )
              : pipe(
                  A.head(positional),
                  Option.match({
                    onNone: () => bad("missing script path"),
                    onSome: (p) => Effect.succeed({ _tag: "Script", path: resolve(p), readOnly: argv.includes("--ro"), timeoutSec }),
                  }),
                );
};

// ---------------------------------------------------------------- MCP

type Rpc = { readonly sid: Option.Option<string>; readonly text: string };

const post = <E>(body: unknown, sid: Option.Option<string>, onError: (m: string) => E): Effect.Effect<Rpc, E> =>
  pipe(
    Effect.tryPromise({
      try: (signal) =>
        fetch(MCP_URL, {
          method: "POST",
          signal,
          headers: Option.match(sid, { onNone: () => HEADERS, onSome: (s) => ({ ...HEADERS, "MCP-Session-Id": s }) }),
          body: JSON.stringify(body),
        }),
      catch: (e) => onError(`fetch ${MCP_URL}: ${String(e)}`),
    }),
    Effect.flatMap((r) =>
      pipe(
        Effect.tryPromise({ try: () => r.text(), catch: (e) => onError(`body: ${String(e)}`) }),
        Effect.map((text) => ({ sid: Option.orElse(Option.fromNullable(r.headers.get("mcp-session-id")), () => sid), text })),
      ),
    ),
  );

const setupError = (m: string) => new McpSetupError({ message: m });
const noResponse = (m: string) => new McpNoResponse({ message: m });

const openSession: Effect.Effect<Option.Option<string>, McpSetupError> = pipe(
  post(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: pluginManifest.name, version: pluginManifest.version } } },
    Option.none(),
    setupError,
  ),
  Effect.tap((init) => post({ jsonrpc: "2.0", method: "notifications/initialized" }, init.sid, setupError)),
  Effect.map((init) => init.sid),
);

/** The JSON-RPC body; a text/event-stream answer carries it on its last `data:` line. */
const rpcPayload = (text: string): string =>
  /^\s*(event|data):/m.test(text)
    ? pipe(
        A.findLast(text.split("\n"), (l) => l.startsWith("data:")),
        Option.map((l) => l.slice(5).trim()),
        Option.getOrElse(() => text),
      )
    : text;

const RpcResult = Schema.Struct({
  result: Schema.optional(
    Schema.Struct({
      isError: Schema.optional(Schema.Boolean),
      content: Schema.optional(Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String), data: Schema.optional(Schema.String) }))),
    }),
  ),
  error: Schema.optional(Schema.Unknown),
});

type Rendered = { readonly out: string; readonly isError: boolean };

const render = (text: string): Effect.Effect<Rendered, FsError> =>
  pipe(
    Schema.decodeUnknown(Schema.parseJson(RpcResult))(rpcPayload(text)),
    Effect.matchEffect({
      onFailure: () => Effect.succeed({ out: `unparsed MCP response: ${text.slice(0, 2000)}`, isError: true }),
      onSuccess: (r) =>
        Option.match(Option.fromNullable(r.result), {
          onNone: () => Effect.succeed({ out: `MCP error: ${JSON.stringify(r.error)}`, isError: true }),
          onSome: (res) => {
            const content = res.content ?? [];
            return pipe(
              Effect.forEach(
                A.filterMap(content, (c, i) => (c.type === "image" && c.data !== undefined ? Option.some({ i, data: c.data }) : Option.none())),
                ({ i, data }) =>
                  pipe(
                    ensureStateDir(),
                    Effect.zipRight(
                      Effect.tryPromise({
                        try: () => writeFile(join(stateDir(), `shot-${i}.png`), Buffer.from(data, "base64")),
                        catch: (e) => new FsError({ message: `write image: ${String(e)}` }),
                      }),
                    ),
                  ),
              ),
              Effect.as({
                out: A.join(
                  A.map(content, (c, i) => (c.type === "text" ? (c.text ?? "") : `[${c.type} -> ${join(stateDir(), `shot-${i}.png`)}]`)),
                  "\n",
                ),
                isError: res.isError === true,
              }),
            );
          },
        }),
    }),
  );

// ---------------------------------------------------------------- guard

const refused = (message: string, exitCode: number) => new Refused({ message, exitCode });

/** Clears a stale lock, refuses while the lock is held, refuses when Fusion is not running. */
const settleLock = (status: Status): Effect.Effect<void, Refused | FsError> =>
  Effect.gen(function* () {
    const lock = yield* pipe(readLock, Effect.mapError((e) => refused(`${e.message}; inspect it, then remove it only if --status proves Fusion idle`, 3)));
    yield* Option.match(lock, {
      onNone: () => Effect.void,
      onSome: (l): Effect.Effect<void, Refused | FsError> =>
        pipe(judgeLock(l, status), (v) =>
          v._tag === "Held"
            ? Effect.fail(refused(`not sent: lock ${lockPath()} is held. ${v.reason}`, 3))
            : pipe(removeLock, Effect.zipRight(Console.error(`fusion-kit: cleared stale lock of run ${l.runId} (${lockPath()}): ${v.reason}`))),
        ),
    });
    yield* status.fusionRunning ? Effect.void : Effect.fail(refused("not sent: Fusion is not running", 4));
  });

/** Clears a stale lock or refuses; then refuses unless Fusion runs and its logs show it idle. */
const precheck: Effect.Effect<Status, Refused | FsError> = Effect.gen(function* () {
  const status = yield* readStatus;
  yield* settleLock(status);
  yield* status.busy.length === 0
    ? Effect.void
    : Effect.fail(refused(`not sent: Fusion is busy: ${status.busy.join("; ")}. Wait and check --status, or ask the user. Never force.`, 3));
  yield* Option.match(mtextEchoNote(status), {
    onNone: () => Effect.void,
    onSome: (n) => Console.error(`fusion-kit warning: sending with ${n}; after a text add, save and check the AcCore log shows "Save: Success"`),
  });
  return status;
});

/** Like precheck, but passes only when a pending AcCore prompt is the sole busy sign. */
const recoverPrecheck: Effect.Effect<Status, Refused | FsError> = Effect.gen(function* () {
  const status = yield* readStatus;
  yield* settleLock(status);
  const blockers = recoverBlockers(status);
  yield* blockers.length === 0
    ? Effect.void
    : Effect.fail(
        refused(`not sent: --recover-prompt runs only when a pending AcCore prompt is the sole busy sign. Blocked by: ${blockers.join("; ")}`, 3),
      );
  return status;
});

const installSignalHandlers = (lock: Lock): Effect.Effect<void> =>
  Effect.sync(() =>
    A.forEach(
      [
        ["SIGINT", 130],
        ["SIGTERM", 143],
        ["SIGHUP", 129],
      ] satisfies ReadonlyArray<readonly [NodeJS.Signals, number]>,
      ([sig, code]) =>
        process.on(sig, () => {
          markPossiblyRunningSync(lock);
          console.error(`fusion-kit: killed (${sig}); lock kept as possibly-running for run ${lock.runId}. Do not resend; check --status.`);
          process.exit(code);
        }),
    ),
  );

type Request = { readonly tool: string; readonly args: unknown; readonly scriptPath: string | null; readonly sha256: string | null; readonly markers: boolean };

const buildRequest = (cmd: Extract<Cmd, { _tag: "Script" | "Tool" }>, runId: string): Effect.Effect<Request, Refused> =>
  cmd._tag === "Tool"
    ? pipe(
        Effect.try(() => JSON.parse(cmd.json)),
        Effect.mapError(() => refused(`--tool args are not valid JSON: ${cmd.json}`, 2)),
        Effect.flatMap((args) =>
          cmd.name === "fusion_mcp_execute"
            ? Effect.fail(refused("send scripts as a file (fusion.ts <script.ts>), not via --tool fusion_mcp_execute", 2))
            : Effect.succeed({ tool: cmd.name, args, scriptPath: null, sha256: null, markers: false }),
        ),
      )
    : pipe(
        Effect.tryPromise({ try: () => readFile(cmd.path, "utf8"), catch: (e) => refused(`read script: ${String(e)}`, 2) }),
        Effect.map((script) => {
          const tagged = tagScript(script, runId);
          return {
            tool: "fusion_mcp_execute",
            args: { featureType: "script", object: { script: tagged.text, language: "typescript", ...(cmd.readOnly ? { readOnly: true } : {}) } },
            scriptPath: cmd.path,
            sha256: createHash("sha256").update(script).digest("hex"),
            markers: tagged.markers,
          };
        }),
      );

/**
 * Takes the lock, sends the request and prints the response. Releases the lock on a response; keeps it as
 * possibly-running when none comes (Refused, exit 5).
 */
const dispatch = (request: Request, runId: string, status: Status, timeoutSec: number) =>
  Effect.gen(function* () {
    const now = new Date();
    const lock: Lock = {
      pid: process.pid,
      runId,
      tool: request.tool,
      script: request.scriptPath,
      sha256: request.sha256,
      startedAt: now.toISOString(),
      startedStamp: logStamp(now),
      appLog: Option.getOrNull(status.appLog),
      state: "running",
    };
    yield* pipe(createLock(lock), Effect.catchTag("LockExists", () => Effect.fail(refused("not sent: another client took the lock just now", 3))));
    yield* installSignalHandlers(lock);
    yield* Console.error(`fusion-kit: run ${runId} (${request.scriptPath ?? request.tool}), timeout ${timeoutSec}s`);
    const sid = yield* pipe(openSession, Effect.tapError(() => removeLock));
    const res = yield* pipe(
      post({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: request.tool, arguments: request.args } }, sid, noResponse),
      Effect.timeoutFail({ duration: Duration.seconds(timeoutSec), onTimeout: () => noResponse(`no response within ${timeoutSec}s`) }),
      Effect.tapError(() => writeLock({ ...lock, state: "possibly-running" })),
      Effect.mapError((e) =>
        e._tag === "McpNoResponse"
          ? refused(
              `${e.message}. Fusion may still be running run ${runId}; lock kept as possibly-running. Do NOT resend. Check \`${clientCommand()} --status\`; wait or ask the user.`,
              5,
            )
          : e,
      ),
    );
    yield* removeLock;
    const rendered = yield* render(res.text);
    yield* Effect.forEach(markerWarnings(rendered.out, runId, request.markers, rendered.isError), (w) => Console.error(`fusion-kit warning: ${w}`));
    yield* rendered.isError ? Console.error(rendered.out) : Console.log(rendered.out);
    return rendered;
  });

const send = (cmd: Extract<Cmd, { _tag: "Script" | "Tool" }>) =>
  Effect.gen(function* () {
    const runId = randomUUID();
    const request = yield* buildRequest(cmd, runId);
    const status = yield* precheck;
    const rendered = yield* dispatch(request, runId, status, cmd.timeoutSec);
    return rendered.isError ? 1 : 0;
  });

// ---------------------------------------------------------------- commands

const statusCmd = Effect.gen(function* () {
  const status = yield* readStatus;
  const lock = yield* pipe(readLock, Effect.either);
  yield* Either.match(lock, { onLeft: (e) => Console.log(`lock: ${e.message}`), onRight: () => Effect.void });
  yield* Console.log(describeStatus(status, Either.getOrElse(lock, () => Option.none())));
  return !status.fusionRunning ? 4 : status.busy.length === 0 && Either.match(lock, { onLeft: () => false, onRight: Option.isNone }) ? 0 : 3;
});

/** Clears the lock when the logs prove its run finished; exit 3 when it is kept. */
const clearLockCmd = Effect.gen(function* () {
  const status = yield* readStatus;
  const lock = yield* pipe(readLock, Effect.mapError((e) => refused(e.message, 3)));
  return yield* Option.match(lock, {
    onNone: () => pipe(Console.log("no lock"), Effect.as(0)),
    onSome: (l) =>
      pipe(judgeLock(l, status), (v) =>
        v._tag === "Held"
          ? pipe(Console.error(`lock ${lockPath()} kept: ${v.reason}`), Effect.as(3))
          : pipe(removeLock, Effect.zipRight(Console.log(`lock of run ${l.runId} cleared (${lockPath()}): ${v.reason}`)), Effect.as(0)),
      ),
  });
});

/** Status once the AcCore prompt is gone, or after `attemptsLeft` more polls. */
const awaitPromptCleared = (attemptsLeft: number): Effect.Effect<Status, FsError> =>
  pipe(
    readStatus,
    Effect.flatMap((s) =>
      Option.isNone(s.acCorePrompt) || attemptsLeft <= 0
        ? Effect.succeed(s)
        : pipe(Effect.sleep(Duration.millis(RECOVER_POLL_MS)), Effect.zipRight(awaitPromptCleared(attemptsLeft - 1))),
    ),
  );

const recoverPromptCmd = (timeoutSec: number) =>
  Effect.gen(function* () {
    const runId = randomUUID();
    const status = yield* recoverPrecheck;
    yield* Console.error(
      `fusion-kit: AcCore waits at "${Option.getOrElse(status.acCorePrompt, () => "?")}"; sending the built-in recover-prompt script (terminateActiveCommand)`,
    );
    const tagged = tagScript(RECOVER_SCRIPT, runId);
    const rendered = yield* dispatch(
      {
        tool: "fusion_mcp_execute",
        args: { featureType: "script", object: { script: tagged.text, language: "typescript" } },
        scriptPath: "built-in:recover-prompt",
        sha256: createHash("sha256").update(RECOVER_SCRIPT).digest("hex"),
        markers: tagged.markers,
      },
      runId,
      status,
      timeoutSec,
    );
    const after = yield* awaitPromptCleared(Math.ceil((RECOVER_WAIT_SEC * 1000) / RECOVER_POLL_MS));
    yield* statusCmd;
    return yield* Option.match(after.acCorePrompt, {
      onNone: () =>
        pipe(
          Console.log(`recover-prompt: AcCore prompt cleared${rendered.isError ? " (the script reported an error, see above)" : ""}. Check the last drawing change is present; report to the user.`),
          Effect.as(0),
        ),
      onSome: (p) =>
        pipe(
          Console.error(
            `recover-prompt: AcCore still waits at "${p}" after ${RECOVER_WAIT_SEC}s. Do not resend. Ask the user to press Esc in the Fusion drawing window, then check --status.`,
          ),
          Effect.as(EXIT_STILL_STUCK),
        ),
    });
  });

/** Read-only: never sends to Fusion and never writes the lock. */
const watchCmd = (since: number, color: boolean) =>
  pipe(
    Console.error(`fusion-kit: watching Fusion's logs, ${lockPath()} and the busy state (Ctrl-C to stop)`),
    Effect.zipRight(watch({ since, color, stopAfter: WATCH_STOP_AFTER })),
    Effect.as(0),
  );

const program = pipe(
  parseArgs(Bun.argv.slice(2)),
  Effect.flatMap((cmd) =>
    cmd._tag === "Status"
      ? statusCmd
      : cmd._tag === "ClearLock"
        ? clearLockCmd
        : cmd._tag === "RecoverPrompt"
          ? recoverPromptCmd(cmd.timeoutSec)
          : cmd._tag === "Watch"
            ? watchCmd(cmd.since, cmd.color)
            : send(cmd),
  ),
  Effect.catchTags({
    Refused: (e) => pipe(Console.error(e.message), Effect.as(e.exitCode)),
    FsError: (e) => pipe(Console.error(`fusion-kit: ${e.message}`), Effect.as(1)),
    McpSetupError: (e) => pipe(Console.error(`not sent (MCP session setup failed, lock released): ${e.message}`), Effect.as(4)),
  }),
  Effect.catchAllDefect((d) => pipe(Console.error(`fusion-kit defect: ${String(d)}`), Effect.as(1))),
  Effect.flatMap((code) => Effect.sync(() => process.exit(code))),
);

Effect.runPromise(program);

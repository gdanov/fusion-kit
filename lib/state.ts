/**
 * Fusion busy detection (from Fusion's own log files) and the client lock.
 * Shared by cli/fusion.ts and the hooks. Reads files and process state only; never talks to Fusion.
 */
import { Array as A, Effect, Option, Order, Schema, pipe } from "effect";
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { open, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { FsError, LockExists } from "./errors";

const findPluginRoot = (dir: string): string =>
  existsSync(join(dir, ".claude-plugin", "plugin.json")) || dirname(dir) === dir ? dir : findPluginRoot(dirname(dir));

/** The plugin directory: the nearest ancestor of this module holding .claude-plugin/plugin.json (source or bundle). */
export const kitRoot = findPluginRoot(import.meta.dir);

/** The client the agent runs: the bundled skill script, or cli/fusion.ts when the kit runs from source. */
export const clientPath = (): string =>
  import.meta.path.endsWith(".js") ? join(kitRoot, "skills", "fusion", "scripts", "fusion.js") : join(kitRoot, "cli", "fusion.ts");

/** The command line that runs the client, for messages to the agent. */
export const clientCommand = (): string => `bun ${/\s/.test(clientPath()) ? `"${clientPath()}"` : clientPath()}`;

/** Per-machine state (lock, hook audit log, screenshots): FUSION_KIT_STATE_DIR, else ~/Library/Caches/fusion-kit. */
export const stateDir = (): string => process.env.FUSION_KIT_STATE_DIR ?? join(homedir(), "Library", "Caches", "fusion-kit");

export const ensureStateDir = (): Effect.Effect<string, FsError> =>
  Effect.try({
    try: () => {
      mkdirSync(stateDir(), { recursive: true });
      return stateDir();
    },
    catch: (e) => new FsError({ message: `create state dir ${stateDir()}: ${String(e)}` }),
  });

export const lockPath = (): string => join(stateDir(), "fusion.lock");

const fusionDataRoot = (): string =>
  process.env.FUSION_KIT_FUSION_DATA ?? join(homedir(), "Library/Application Support/Autodesk/Autodesk Fusion 360");

// ---------------------------------------------------------------- time

const pad = (n: number): string => String(n).padStart(2, "0");

/** Local time in Fusion's log format, e.g. 20261210T174359. */
export const logStamp = (d: Date): string =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

// ---------------------------------------------------------------- AppLogFile

export type LogEvent = {
  readonly kind: "exec-start" | "exec-end" | "read-start" | "read-end";
  readonly ts: string;
  readonly runId: Option.Option<string>;
  readonly detail: string;
};

const RUN_MARK = /fusion-kit run ([0-9a-f-]{36})/;

const patterns: ReadonlyArray<readonly [LogEvent["kind"], RegExp]> = [
  ["exec-start", /MCP:Execute\.cpp:\d+: executeExecuteOperation called/],
  ["exec-end", /MCPAnalytics tracked: (mcp_execute_\w+ \([^)]*\))/],
  ["read-start", /MCP:Read\.cpp:\d+: executeReadOperation called/],
  ["read-end", /MCPAnalytics tracked: (mcp_read_\w+ \([^)]*\))/],
];

const classify = (line: string): Option.Option<LogEvent> =>
  pipe(
    A.findFirst(patterns, ([, re]) => re.test(line)),
    Option.map(([kind, re]) => ({
      kind,
      ts: line.slice(0, 15),
      runId: pipe(Option.fromNullable(RUN_MARK.exec(line.slice(0, 2000))), Option.flatMap((m) => Option.fromNullable(m[1]))),
      detail: pipe(Option.fromNullable(re.exec(line)), Option.flatMap((m) => Option.fromNullable(m[1])), Option.getOrElse(() => "")),
    })),
  );

/** MCP start/finish events in an AppLogFile, in order. */
export const scanAppLog = (text: string): ReadonlyArray<LogEvent> =>
  A.filterMap(text.split("\n"), (l) => (l.includes("MCP") ? classify(l) : Option.none()));

const depth = (events: ReadonlyArray<LogEvent>, start: LogEvent["kind"], end: LogEvent["kind"]): number =>
  A.reduce(events, 0, (d, e) => (e.kind === start ? d + 1 : e.kind === end ? Math.max(0, d - 1) : d));

/** Executes / reads started and not finished. Nested calls finish LIFO, so a count is enough. */
export const openCounts = (events: ReadonlyArray<LogEvent>) => ({
  exec: depth(events, "exec-start", "exec-end"),
  read: depth(events, "read-start", "read-end"),
});

export type RunTrace = {
  readonly started: string;
  readonly finished: Option.Option<{ readonly ts: string; readonly detail: string }>;
};

/** Where the execute carrying `fusion-kit run <runId>` started and, if so, finished (nesting-aware). */
export const traceRun = (events: ReadonlyArray<LogEvent>, runId: string): Option.Option<RunTrace> =>
  pipe(
    A.findFirstIndex(events, (e) => e.kind === "exec-start" && Option.contains(e.runId, runId)),
    Option.flatMap((i) =>
      pipe(
        A.get(events, i),
        Option.map((start) => ({
          started: start.ts,
          finished: A.reduce(
            A.drop(events, i + 1),
            { depth: 1, end: Option.none<{ readonly ts: string; readonly detail: string }>() },
            (s, e) =>
              Option.isSome(s.end)
                ? s
                : e.kind === "exec-start"
                  ? { ...s, depth: s.depth + 1 }
                  : e.kind === "exec-end"
                    ? s.depth === 1
                      ? { depth: 0, end: Option.some({ ts: e.ts, detail: e.detail }) }
                      : { ...s, depth: s.depth - 1 }
                    : s,
          ).end,
        })),
      ),
    ),
  );

// ---------------------------------------------------------------- FusionDrawing.log

export type DrawingCmd = { readonly name: string; readonly ts: string; readonly pid: number };

const CMD_START = /^(\d{8}T\d{6}) \S+ \.(\d+) cmd will Start: (\S+)/;
const CMD_END = /^\d{8}T\d{6} \S+ \.\d+ cmd Finished: (\S+)/;

/** Drawing (AcCore) commands with "cmd will Start" and no matching "cmd Finished". */
export const openDrawingCommands = (text: string): ReadonlyArray<DrawingCmd> =>
  A.reduce(text.split("\n"), A.empty<DrawingCmd>(), (open, l) =>
    pipe(
      Option.fromNullable(CMD_START.exec(l)),
      Option.match({
        onSome: (m) => A.append(open, { ts: m[1] ?? "", pid: Number(m[2]), name: m[3] ?? "" }),
        onNone: () =>
          pipe(
            Option.fromNullable(CMD_END.exec(l)),
            Option.flatMap((m) => A.findLastIndex(open, (c) => c.name === m[1])),
            Option.match({ onNone: () => open, onSome: (i) => A.remove(open, i) }),
          ),
      }),
    ),
  );

// ---------------------------------------------------------------- AcCore log

const PROMPT = /^(Specify|Select|Enter|Press)\b/;
const CANCELLED = /\*Cancel\*$/;

/**
 * The AcCore prompt waiting for input, if the log's last non-empty line is one ("Command: Specify opposite corner").
 * A prompt line ending in `*Cancel*` ("Specify base point: *Cancel*") is a cancelled command, not a pending prompt.
 */
export const pendingAcCorePrompt = (text: string): Option.Option<string> =>
  pipe(
    A.findLast(text.split(/\r?\n/), (l) => l.trim() !== ""),
    Option.map((l) => l.trim().replace(/^Command:\s*/, "")),
    Option.filter((l) => PROMPT.test(l) && !CANCELLED.test(l)),
  );

const ACCORE_CMD = /^Command:\s*(_\S+)/;

/** The last command the AcCore log names on a `Command: _<NAME>` line, e.g. "_MTEXT". */
export const lastAcCoreCommand = (text: string): Option.Option<string> =>
  pipe(
    A.filterMap(text.split(/\r?\n/), (l) => pipe(Option.fromNullable(ACCORE_CMD.exec(l.trim())), Option.flatMap((m) => Option.fromNullable(m[1])))),
    A.last,
  );

const CMD_FINISHED = /^\d{8}T\d{6} \S+ \.\d+ cmd Finished: (\S+) Reason: (\d+)/;

/** True when FusionDrawing.log's latest `cmd will Start: <name>` is followed by `cmd Finished: <name> Reason: 1`. */
export const drawingCommandFinished = (text: string, name: string): boolean =>
  pipe(
    A.reduce(text.split("\n"), Option.none<boolean>(), (seen, l) => {
      const start = CMD_START.exec(l);
      const end = CMD_FINISHED.exec(l);
      return start !== null && start[3] === name ? Option.some(false) : end !== null && end[1] === name ? Option.map(seen, () => end[2] === "1") : seen;
    }),
    Option.getOrElse(() => false),
  );

// ---------------------------------------------------------------- MTEXT echo exemption (opt-in)

const MTEXT_ECHO = /^Specify opposite corner \[Height\/Justify\/Line spacing\/Rotation\/Style\/Width\/Columns\]/;

/** FUSION_KIT_MTEXT_ECHO_OK=1: a leftover MTEXT corner prompt of a finished MTEXT is not a busy reason. Default off. */
export const mtextEchoOptIn = (): boolean => process.env.FUSION_KIT_MTEXT_ECHO_OK === "1";

export type EchoEvidence = {
  readonly prompt: Option.Option<string>;
  readonly acCoreLog: string;
  readonly drawingLog: string;
  readonly drawingOpen: ReadonlyArray<DrawingCmd>;
  readonly openExec: number;
  readonly openRead: number;
};

/**
 * True when the pending prompt is the MTEXT corner prompt, AcCore's last command is _MTEXT, FusionDrawing.log shows the
 * latest MTEXT finished with Reason 1, and no drawing command or MCP execute/read is open.
 */
export const harmlessMtextEcho = (e: EchoEvidence): boolean =>
  Option.exists(e.prompt, (p) => MTEXT_ECHO.test(p)) &&
  Option.contains(lastAcCoreCommand(e.acCoreLog), "_MTEXT") &&
  drawingCommandFinished(e.drawingLog, "MTEXT") &&
  e.drawingOpen.length === 0 &&
  e.openExec === 0 &&
  e.openRead === 0;

// ---------------------------------------------------------------- processes

const pgrep = (pattern: string): Effect.Effect<boolean> =>
  Effect.sync(() => Bun.spawnSync(["pgrep", "-f", pattern]).exitCode === 0);

const procOverride = (name: string): Option.Option<boolean> =>
  pipe(
    Option.fromNullable(process.env.FUSION_KIT_PROCS),
    Option.map((v) => v.split(",").map((s) => s.trim()).includes(name)),
  );

export const fusionRunning: Effect.Effect<boolean> = pipe(
  procOverride("fusion"),
  Option.match({ onSome: Effect.succeed, onNone: () => pgrep("Autodesk Fusion.app/Contents/MacOS/Autodesk Fusion") }),
);

export const acCoreRunning: Effect.Effect<boolean> = pipe(
  procOverride("accore"),
  Option.match({ onSome: Effect.succeed, onNone: () => pgrep("AcCoreConsole.app/Contents/MacOS/AcCoreConsole") }),
);

/** True when a process with this pid exists (signal 0 probe; EPERM also means it exists). */
export const pidAlive = (pid: number): boolean =>
  Effect.runSync(
    pipe(
      Effect.try(() => process.kill(pid, 0)),
      Effect.map(() => true),
      Effect.catchAll((e) => Effect.succeed(e.error instanceof Error && "code" in e.error && e.error.code === "EPERM")),
    ),
  );

// ---------------------------------------------------------------- files

const newestBy = (paths: ReadonlyArray<string>): Option.Option<string> =>
  pipe(
    A.filterMap(paths, (p) =>
      pipe(
        Effect.try(() => statSync(p).mtimeMs),
        Effect.option,
        Effect.runSync,
        Option.map((m): readonly [string, number] => [p, m]),
      ),
    ),
    A.sort(Order.mapInput(Order.number, ([, m]: readonly [string, number]) => -m)),
    A.head,
    Option.map(([p]) => p),
  );

const listDir = (dir: string): ReadonlyArray<string> =>
  pipe(Effect.try(() => readdirSync(dir)), Effect.orElseSucceed(() => A.empty<string>()), Effect.runSync);

/** The Fusion logs folder holding the newest AppLogFile*.log (FUSION_KIT_LOG_DIR overrides). */
export const logDir = (): Option.Option<string> =>
  pipe(
    Option.fromNullable(process.env.FUSION_KIT_LOG_DIR),
    Option.orElse(() =>
      pipe(
        listDir(fusionDataRoot()),
        A.map((id) => join(fusionDataRoot(), id, "logs")),
        A.flatMap((d) => A.map(A.filter(listDir(d), (f) => /^AppLogFile.*\.log$/.test(f)), (f) => join(d, f))),
        newestBy,
        Option.map((p) => resolve(p, "..")),
      ),
    ),
  );

/** Newest file (by mtime) in `dir` whose name matches `re`. */
export const newestIn = (dir: string, re: RegExp): Option.Option<string> =>
  newestBy(A.map(A.filter(listDir(dir), (f) => re.test(f)), (f) => join(dir, f)));

const isMissing = (e: unknown): boolean => e instanceof Error && "code" in e && e.code === "ENOENT";

/** File text; a missing file reads as "" (an absent FusionDrawing.log means no drawing commands, not an error). */
const readText = (p: string): Effect.Effect<string, FsError> =>
  pipe(
    Effect.tryPromise({ try: () => readFile(p, "utf8"), catch: (e) => e }),
    Effect.catchAll((e) => (isMissing(e) ? Effect.succeed("") : Effect.fail(new FsError({ message: `read ${p}: ${String(e)}` })))),
  );

const readOptional = (p: Option.Option<string>): Effect.Effect<string, FsError> =>
  Option.match(p, { onNone: () => Effect.succeed(""), onSome: readText });

// ---------------------------------------------------------------- status

export type Status = {
  readonly fusionRunning: boolean;
  readonly logDir: Option.Option<string>;
  readonly appLog: Option.Option<string>;
  readonly events: ReadonlyArray<LogEvent>;
  readonly openExec: number;
  readonly openRead: number;
  readonly drawingOpen: ReadonlyArray<DrawingCmd>;
  readonly acCoreRunning: boolean;
  readonly acCorePrompt: Option.Option<string>;
  readonly mtextEchoOptIn: boolean;
  /** Opted in and the pending prompt is a harmless MTEXT echo, so it is left out of `busy`. */
  readonly mtextEchoExempt: boolean;
  /** Reasons Fusion is (or may be) busy. Empty = idle. */
  readonly busy: ReadonlyArray<string>;
};

/** Busy state of Fusion from its logs and processes. No MCP call. */
export const readStatus: Effect.Effect<Status, FsError> = Effect.gen(function* () {
  const running = yield* fusionRunning;
  const accore = yield* acCoreRunning;
  const dir = logDir();
  const appLog = Option.flatMap(dir, (d) => newestIn(d, /^AppLogFile.*\.log$/));
  const events = scanAppLog(yield* readOptional(appLog));
  const counts = openCounts(events);
  const drawingLog = yield* readOptional(Option.map(dir, (d) => join(d, "FusionDrawing.log")));
  const drawingOpen = A.filter(openDrawingCommands(drawingLog), (c) => pidAlive(c.pid));
  const acCoreLog = accore ? yield* readOptional(Option.flatMap(dir, (d) => newestIn(d, /^AcCore.*\.log$/))) : "";
  const acCorePrompt = pendingAcCorePrompt(acCoreLog);
  const optIn = mtextEchoOptIn();
  const exempt =
    optIn && harmlessMtextEcho({ prompt: acCorePrompt, acCoreLog, drawingLog, drawingOpen, openExec: counts.exec, openRead: counts.read });
  const busy = running
    ? A.getSomes([
        Option.isNone(appLog) ? Option.some("cannot find Fusion's AppLogFile*.log; busy state unknown") : Option.none(),
        counts.exec > 0
          ? Option.some(`${counts.exec} MCP execute call(s) started and not finished (AppLogFile: executeExecuteOperation without mcp_execute_* tracked)`)
          : Option.none(),
        counts.read > 0 ? Option.some(`${counts.read} MCP read call(s) started and not finished`) : Option.none(),
        ...A.map(drawingOpen, (c) => Option.some(`drawing command ${c.name} started ${c.ts} and not finished (FusionDrawing.log)`)),
        exempt ? Option.none() : Option.map(acCorePrompt, (p) => `AcCore is waiting at a prompt: "${p}" (AcCore log)`),
      ])
    : A.empty<string>();
  return {
    fusionRunning: running,
    logDir: dir,
    appLog,
    events,
    openExec: counts.exec,
    openRead: counts.read,
    drawingOpen,
    acCoreRunning: accore,
    acCorePrompt,
    mtextEchoOptIn: optIn,
    mtextEchoExempt: exempt,
    busy,
  };
});

/** "accore pending prompt: <p> (treated as harmless MTEXT echo: opt-in)" while the exemption is in effect. */
export const mtextEchoNote = (s: Status): Option.Option<string> =>
  pipe(
    Option.filter(s.acCorePrompt, () => s.mtextEchoExempt),
    Option.map((p) => `accore pending prompt: ${p} (treated as harmless MTEXT echo: opt-in)`),
  );

// ---------------------------------------------------------------- lock

export const LockSchema = Schema.Struct({
  pid: Schema.Number,
  runId: Schema.String,
  tool: Schema.String,
  script: Schema.NullOr(Schema.String),
  sha256: Schema.NullOr(Schema.String),
  startedAt: Schema.String,
  startedStamp: Schema.String,
  appLog: Schema.NullOr(Schema.String),
  state: Schema.Literal("running", "possibly-running"),
});
export type Lock = typeof LockSchema.Type;

const decodeLock = Schema.decodeUnknown(Schema.parseJson(LockSchema));

/** The lock, if the file exists. A lock file that does not parse fails (treated as held by callers). */
export const readLock: Effect.Effect<Option.Option<Lock>, FsError> = Effect.suspend(() => {
  const path = lockPath();
  return pipe(
    Effect.tryPromise({ try: () => readFile(path, "utf8"), catch: (e) => e }),
    Effect.map(Option.some),
    Effect.catchAll((e) =>
      isMissing(e) ? Effect.succeed(Option.none<string>()) : Effect.fail(new FsError({ message: `read lock ${path}: ${String(e)}` })),
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(Option.none<Lock>()),
        onSome: (text) =>
          pipe(
            decodeLock(text),
            Effect.map(Option.some),
            Effect.mapError((e) => new FsError({ message: `lock file ${path} is malformed: ${e.message}` })),
          ),
      }),
    ),
  );
});

const lockJson = (lock: Lock): string => JSON.stringify(lock, null, 2);

/** Atomically create the lock file in the state dir (open with "wx"); fails with LockExists when it is already there. */
export const createLock = (lock: Lock): Effect.Effect<void, FsError | LockExists> =>
  Effect.acquireUseRelease(
    pipe(
      ensureStateDir(),
      Effect.zipRight(
        pipe(
          Effect.tryPromise({ try: () => open(lockPath(), "wx"), catch: (e) => e }),
          Effect.mapError((e) =>
            e instanceof Error && "code" in e && e.code === "EEXIST" ? new LockExists() : new FsError({ message: `create lock: ${String(e)}` }),
          ),
        ),
      ),
    ),
    (fh) => Effect.tryPromise({ try: () => fh.writeFile(lockJson(lock)), catch: (e) => new FsError({ message: `write lock: ${String(e)}` }) }),
    (fh) => Effect.promise(() => fh.close()),
  );

export const writeLock = (lock: Lock): Effect.Effect<void, FsError> =>
  Effect.tryPromise({ try: () => writeFile(lockPath(), lockJson(lock)), catch: (e) => new FsError({ message: `write lock: ${String(e)}` }) });

export const removeLock: Effect.Effect<void, FsError> = Effect.suspend(() =>
  Effect.tryPromise({ try: () => unlink(lockPath()), catch: (e) => new FsError({ message: `remove lock ${lockPath()}: ${String(e)}` }) }),
);

/** Synchronous lock rewrite for signal handlers; a failure is printed to stderr (no telemetry in this project). */
export const markPossiblyRunningSync = (lock: Lock): void =>
  pipe(
    Effect.try(() => writeFileSync(lockPath(), lockJson({ ...lock, state: "possibly-running" }))),
    Effect.catchAll((e) => Effect.sync(() => console.error(`fusion-kit: could not mark lock possibly-running: ${String(e.error)}`))),
    Effect.runSync,
  );

// ---------------------------------------------------------------- stale-lock verdict

export type LockVerdict =
  | { readonly _tag: "Held"; readonly reason: string }
  | { readonly _tag: "Finished"; readonly reason: string };

/** Whether a lock may be cleared: its client is dead and the logs prove its run is over. */
export const judgeLock = (lock: Lock, status: Status): LockVerdict => {
  const trace = traceRun(status.events, lock.runId);
  const sameLog = Option.contains(status.appLog, lock.appLog ?? "");
  const held = (reason: string): LockVerdict => ({ _tag: "Held", reason });
  const finished = (reason: string): LockVerdict => ({ _tag: "Finished", reason });
  return pidAlive(lock.pid)
    ? held(`client pid ${lock.pid} is still running run ${lock.runId} (${lock.script ?? lock.tool}, since ${lock.startedAt})`)
    : !status.fusionRunning
      ? finished("Fusion is not running")
      : !sameLog
        ? finished(`Fusion restarted since the lock was taken (log ${Option.getOrElse(status.appLog, () => "?")})`)
        : Option.match(trace, {
            onSome: (t) =>
              Option.match(t.finished, {
                onSome: (f) => finished(`run ${lock.runId} finished at ${f.ts} (${f.detail})`),
                onNone: () => held(`Fusion may still be running run ${lock.runId} (started ${t.started}, no completion in the log); wait or ask the user`),
              }),
            onNone: () =>
              status.busy.length === 0
                ? finished(`run ${lock.runId} never reached Fusion's log and Fusion is idle`)
                : held(`Fusion may still be running run ${lock.runId} (${status.busy.join("; ")}); wait or ask the user`),
          });
};

const describeLock = (l: Lock, status: Status): string =>
  `run ${l.runId} pid ${l.pid} ${l.state} since ${l.startedAt} (${l.script ?? l.tool}) -> ${judgeLock(l, status).reason}`;

/** Human-readable status block. */
export const describeStatus = (status: Status, lock: Option.Option<Lock>): string =>
  A.join(
    [
      `state dir: ${stateDir()}`,
      `fusion running: ${status.fusionRunning}`,
      `log dir: ${Option.getOrElse(status.logDir, () => "(not found)")}`,
      `app log: ${Option.getOrElse(status.appLog, () => "(not found)")}`,
      `open MCP executes: ${status.openExec}, open reads: ${status.openRead}`,
      `last MCP event: ${pipe(A.last(status.events), Option.map((e) => `${e.ts} ${e.kind} ${e.detail}`), Option.getOrElse(() => "(none in this log)"))}`,
      `accore running: ${status.acCoreRunning}, pending prompt: ${Option.getOrElse(status.acCorePrompt, () => "(none)")}${status.mtextEchoExempt ? " (treated as harmless MTEXT echo: opt-in)" : ""}`,
      `mtext echo exemption: ${status.mtextEchoOptIn ? "opted in (FUSION_KIT_MTEXT_ECHO_OK=1)" : "off (strict)"}`,
      `open drawing commands: ${status.drawingOpen.length === 0 ? "(none)" : A.join(A.map(status.drawingOpen, (c) => `${c.name}@${c.ts}`), ", ")}`,
      `lock: ${Option.match(lock, { onNone: () => "(none)", onSome: (l) => describeLock(l, status) })}`,
      `busy: ${status.fusionRunning ? (status.busy.length === 0 ? "no (idle)" : A.join(status.busy, "; ")) : "n/a (Fusion not running)"}`,
    ],
    "\n",
  );

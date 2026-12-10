/**
 * --watch: one filtered, human-readable stream of Fusion's logs, the hook audit log, the lock and the busy state.
 * Reads files and process state only; never talks to Fusion and never writes the lock.
 */
import { Array as A, Console, Duration, Effect, Equivalence, Option, Stream, pipe } from "effect";
import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { FsError } from "./errors";
import { auditLogPath } from "./hook";
import { logDir, mtextEchoNote, newestIn, readLock, readStatus, type Lock, type Status } from "./state";

export type Tag = "app" | "accore" | "draw" | "hook" | "lock" | "state";

export type Entry = { readonly time: string; readonly tag: Tag; readonly text: string; readonly alert: boolean };

export type WatchOptions = {
  /** Relevant lines printed per log before following. */
  readonly since: number;
  readonly color: boolean;
  /** Stop after this long (tests); none = until interrupted. */
  readonly stopAfter: Option.Option<Duration.Duration>;
};

const POLL = Duration.millis(Number(process.env.FUSION_KIT_WATCH_POLL_MS ?? 1000));
const MAX_TEXT = 160;

// ---------------------------------------------------------------- time and text

const pad = (n: number): string => String(n).padStart(2, "0");

/** Local wall-clock time, HH:MM:SS. */
export const clock = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

const STAMP = /^(\d{8})T(\d{2})(\d{2})(\d{2}) /;
const PREFIX = /^\d{8}T\d{6} \S+ \S+ /;

const stampTime = (line: string): Option.Option<string> =>
  pipe(Option.fromNullable(STAMP.exec(line)), Option.map((m) => `${m[2] ?? "??"}:${m[3] ?? "??"}:${m[4] ?? "??"}`));

const cut = (s: string): string => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s);

type Text = { readonly text: string; readonly alert: boolean };
const plain = (text: string): Option.Option<Text> => Option.some({ text: cut(text), alert: false });
const alert = (text: string): Option.Option<Text> => Option.some({ text: cut(text), alert: true });

// ---------------------------------------------------------------- line filters

const RUN_MARK = /fusion-kit run ([0-9a-f-]{36})/;
const TRACKED = /MCPAnalytics tracked: (mcp_\w+ \([^)]*\))/;
const SCRIPT_HEAD = /"script":"((?:[^"\\]|\\.){0,200})/;

const runMark = (line: string): Option.Option<string> =>
  pipe(Option.fromNullable(RUN_MARK.exec(line.slice(0, 2000))), Option.flatMap((m) => Option.fromNullable(m[1])));

const payloadOf = (line: string): string =>
  pipe(
    Option.fromNullable(SCRIPT_HEAD.exec(line.slice(0, 4000))),
    Option.flatMap((m) => Option.fromNullable(m[1])),
    Option.map((s) => `script ${s.replace(/\\n/g, " ")}`),
    Option.getOrElse(() => line.replace(/^.*?called with payload:\s*/, "")),
  );

/** What --watch shows of an AppLogFile line: MCP start/end, autosave start, errors; none for anything else. */
export const appText = (line: string): Option.Option<Text> => {
  const body = line.replace(PREFIX, "");
  const tracked = TRACKED.exec(line);
  return line.includes("executeExecuteOperation called")
    ? Option.match(runMark(line), {
        onSome: (id) => plain(`MCP execute start, fusion-kit run ${id}`),
        onNone: () => plain(`MCP execute start (no fusion-kit marker): ${payloadOf(line)}`),
      })
    : line.includes("executeReadOperation called")
      ? plain(`MCP read start: ${payloadOf(line)}`)
      : tracked !== null
        ? (/success=false/.test(line) ? alert : plain)(`MCP end ${tracked[1] ?? ""}`)
        : /Started (forced )?Autosave for:/.test(line)
          ? plain(body)
          : /called with (params|payload):/.test(line)
            ? Option.none()
            : /ERROR|Failed|GETLASTERROR/.test(line)
              ? alert(body)
              : Option.none();
};

/** Every non-empty AcCore line. */
export const acCoreText = (line: string): Option.Option<Text> =>
  pipe(
    Option.some(line.trim()),
    Option.filter((l) => l !== ""),
    Option.flatMap((l) => (/\b(error|failed)\b/i.test(l) ? alert(l) : plain(l))),
  );

/** FusionDrawing.log command start/finish lines only. */
export const drawText = (line: string): Option.Option<Text> =>
  / cmd (will Start|Finished): /.test(line) ? plain(line.replace(PREFIX, "")) : Option.none();

const ISO = /^(\d{4}-\d{2}-\d{2}T\S+Z) /;

const hookTime = (line: string): Option.Option<string> =>
  pipe(
    Option.fromNullable(ISO.exec(line)),
    Option.flatMap((m) => Option.fromNullable(m[1])),
    Option.map((iso) => new Date(iso)),
    Option.filter((d) => !Number.isNaN(d.getTime())),
    Option.map(clock),
  );

export const hookText = (line: string): Option.Option<Text> =>
  pipe(
    Option.some(line.replace(ISO, "").trim()),
    Option.filter((l) => l !== ""),
    Option.flatMap((l) => (/ deny /.test(` ${l} `) ? alert(l) : plain(l))),
  );

// ---------------------------------------------------------------- sources

type Source = {
  readonly tag: Tag;
  readonly locate: () => Option.Option<string>;
  /** The line's own time, when it carries one; lines without one take the previous line's, else the read time. */
  readonly time: (line: string) => Option.Option<string>;
  readonly text: (line: string) => Option.Option<Text>;
};

const inLogDir = (re: RegExp) => (): Option.Option<string> => Option.flatMap(logDir(), (d) => newestIn(d, re));

const SOURCES: ReadonlyArray<Source> = [
  { tag: "app", locate: inLogDir(/^AppLogFile.*\.log$/), time: stampTime, text: appText },
  { tag: "accore", locate: inLogDir(/^AcCore.*\.log$/), time: () => Option.none(), text: acCoreText },
  { tag: "draw", locate: () => Option.map(logDir(), (d) => join(d, "FusionDrawing.log")), time: stampTime, text: drawText },
  { tag: "hook", locate: () => Option.some(auditLogPath()), time: hookTime, text: hookText },
];

type Parsed = { readonly entries: ReadonlyArray<Entry>; readonly last: Option.Option<string> };

/** Entries for complete lines, each stamped with its own time, the last seen time, or `now`. */
export const parseLines = (src: Source, lines: ReadonlyArray<string>, last: Option.Option<string>, now: string): Parsed => {
  const times = A.drop(A.scan(lines, last, (prev, l) => Option.orElse(src.time(l), () => prev)), 1);
  return {
    entries: A.filterMap(A.zip(lines, times), ([l, t]) =>
      Option.map(src.text(l), (p) => ({ tag: src.tag, time: Option.getOrElse(t, () => now), ...p })),
    ),
    last: Option.getOrElse(A.last(times), () => last),
  };
};

// ---------------------------------------------------------------- tailing

type Tail = {
  readonly path: Option.Option<string>;
  /** Bytes consumed: up to and including the last complete line read. */
  readonly offset: number;
  readonly last: Option.Option<string>;
  readonly error: Option.Option<string>;
};

const isMissing = (e: unknown): boolean => e instanceof Error && "code" in e && e.code === "ENOENT";

const decoder = new TextDecoder();

/** Complete lines from `offset` on; a missing file reads as none, a file shorter than `offset` is read from 0. */
const readFrom = (path: string, offset: number): Effect.Effect<{ readonly lines: ReadonlyArray<string>; readonly offset: number }, FsError> =>
  pipe(
    Effect.tryPromise({ try: () => stat(path), catch: (e) => e }),
    Effect.flatMap((st) => {
      const from = st.size < offset ? 0 : offset;
      return pipe(
        Effect.tryPromise({ try: () => Bun.file(path).slice(from, st.size).bytes(), catch: (e) => e }),
        Effect.map((bytes) => {
          const end = bytes.lastIndexOf(10) + 1;
          const text = decoder.decode(bytes.subarray(0, end));
          return { lines: text === "" ? [] : A.map(text.slice(0, -1).split("\n"), (l) => l.replace(/\r$/, "")), offset: from + end };
        }),
      );
    }),
    Effect.catchAll((e) => (isMissing(e) ? Effect.succeed({ lines: [], offset: 0 }) : Effect.fail(new FsError({ message: `read ${path}: ${String(e)}` })))),
  );

const entry = (tag: Tag, text: string, isAlert = false): Entry => ({ time: clock(new Date()), tag, text, alert: isAlert });

type Step<S> = readonly [S, ReadonlyArray<Entry>];
const step = <S>(s: S, entries: ReadonlyArray<Entry>): Step<S> => [s, entries];

/** New entries of `path` since `tail`; a read error is shown once per distinct message and leaves the tail in place. */
const readTail = (src: Source, path: string, tail: Tail, now: string): Effect.Effect<Step<Tail>> =>
  pipe(
    readFrom(path, tail.offset),
    Effect.map(({ lines, offset }) => {
      const parsed = parseLines(src, lines, tail.last, now);
      return step({ path: Option.some(path), offset, last: parsed.last, error: Option.none() }, parsed.entries);
    }),
    Effect.catchAll((e) =>
      Effect.succeed(
        step(
          { ...tail, path: Option.some(path), error: Option.some(e.message) },
          Option.contains(tail.error, e.message) ? [] : [entry(src.tag, e.message, true)],
        ),
      ),
    ),
  );

const samePath = Option.getEquivalence(Equivalence.string);

const notice = (src: Source, path: Option.Option<string>): Entry =>
  Option.match(path, {
    onNone: () => entry(src.tag, "no log file found", true),
    onSome: (p) => entry(src.tag, `following ${basename(p)}`),
  });

const fresh: Tail = { path: Option.none(), offset: 0, last: Option.none(), error: Option.none() };

const readAt = (src: Source, path: Option.Option<string>, tail: Tail, now: string): Effect.Effect<Step<Tail>> =>
  Option.match(path, { onNone: () => Effect.succeed(step(tail, [])), onSome: (p) => readTail(src, p, tail, now) });

/** One poll of a source: new lines of its file; on a newer file, the rest of the old one, a notice, then the new one. */
const follow = (src: Source, tail: Tail, now: string): Effect.Effect<Step<Tail>> => {
  const current = src.locate();
  return samePath(current, tail.path)
    ? readAt(src, current, tail, now)
    : Effect.gen(function* () {
        const [, drained] = yield* readAt(src, tail.path, tail, now);
        const [next, read] = yield* readAt(src, current, fresh, now);
        return step(next, [...drained, notice(src, current), ...read]);
      });
};

/** The notice naming the source's file, then its last `since` entries. */
const backlog = (src: Source, since: number, now: string): Effect.Effect<Step<Tail>> => {
  const current = src.locate();
  return pipe(
    readAt(src, current, fresh, now),
    Effect.map(([tail, entries]) => step(tail, [notice(src, current), ...A.takeRight(entries, since)])),
  );
};

// ---------------------------------------------------------------- lock and busy state

type LockView =
  | { readonly _tag: "None" }
  | { readonly _tag: "Held"; readonly lock: Lock }
  | { readonly _tag: "Bad"; readonly message: string };

const viewLock: Effect.Effect<LockView> = pipe(
  readLock,
  Effect.map(Option.match({ onNone: (): LockView => ({ _tag: "None" }), onSome: (lock): LockView => ({ _tag: "Held", lock }) })),
  Effect.catchAll((e) => Effect.succeed<LockView>({ _tag: "Bad", message: e.message })),
);

const lockKey = (v: LockView): string =>
  v._tag === "None" ? "none" : v._tag === "Bad" ? `bad ${v.message}` : `${v.lock.runId} ${v.lock.state}`;

const heldText = (l: Lock): string => `run ${l.runId} pid ${l.pid} ${l.state} (${l.script ?? l.tool}) since ${l.startedAt}`;

/** The lock line at start. */
export const describeLock = (v: LockView): Entry =>
  v._tag === "None"
    ? entry("lock", "no lock")
    : v._tag === "Bad"
      ? entry("lock", `unreadable: ${v.message}`, true)
      : entry("lock", `held: ${heldText(v.lock)}`, v.lock.state === "possibly-running");

/** The lock line for a transition, none when nothing changed. */
export const lockChange = (prev: LockView, next: LockView): Option.Option<Entry> =>
  lockKey(prev) === lockKey(next)
    ? Option.none()
    : Option.some(
        next._tag === "None"
          ? entry("lock", prev._tag === "Held" ? `released (run ${prev.lock.runId})` : "gone")
          : next._tag === "Bad"
            ? entry("lock", `unreadable: ${next.message}`, true)
            : prev._tag === "Held" && prev.lock.runId === next.lock.runId
              ? entry("lock", `run ${next.lock.runId}: ${prev.lock.state} -> ${next.lock.state}`, next.lock.state === "possibly-running")
              : entry("lock", `taken: ${heldText(next.lock)}`, next.lock.state === "possibly-running"),
      );

/** One-line busy summary, from the same status --status prints. */
export const stateText = (s: Status): string =>
  !s.fusionRunning
    ? "Fusion not running"
    : s.busy.length === 0
      ? Option.match(mtextEchoNote(s), { onNone: () => "idle", onSome: (n) => `idle; ${n}` })
      : `busy: ${A.join(s.busy, "; ")}`;

const viewState: Effect.Effect<string> = pipe(
  readStatus,
  Effect.map(stateText),
  Effect.catchAll((e) => Effect.succeed(`unknown: ${e.message}`)),
);

const stateEntry = (text: string): Entry => entry("state", text, text !== "idle");

// ---------------------------------------------------------------- the stream

type WatchState = { readonly tails: ReadonlyArray<Tail>; readonly lock: LockView; readonly state: string };

const start = (since: number): Effect.Effect<Step<WatchState>> =>
  Effect.gen(function* () {
    const now = clock(new Date());
    const read = yield* Effect.forEach(SOURCES, (src) => backlog(src, since, now));
    const lock = yield* viewLock;
    const state = yield* viewState;
    return step({ tails: A.map(read, ([t]) => t), lock, state }, [...A.flatMap(read, ([, e]) => e), describeLock(lock), stateEntry(state)]);
  });

const poll = (ws: WatchState): Effect.Effect<Step<WatchState>> =>
  Effect.gen(function* () {
    const now = clock(new Date());
    const read = yield* Effect.forEach(A.zip(SOURCES, ws.tails), ([src, tail]) => follow(src, tail, now));
    const lock = yield* viewLock;
    const state = yield* viewState;
    return step({ tails: A.map(read, ([t]) => t), lock, state }, [
      ...A.flatMap(read, ([, e]) => e),
      ...Option.toArray(lockChange(ws.lock, lock)),
      ...(state === ws.state ? [] : [stateEntry(state)]),
    ]);
  });

const COLORS: { readonly [K in Tag]: string } = { app: "36", accore: "35", draw: "34", hook: "33", lock: "32", state: "1" };

const paint = (code: string, s: string): string => `\x1b[${code}m${s}\x1b[0m`;

/** `HH:MM:SS [tag]   text`, with ANSI colors when `color`. */
export const formatEntry = (e: Entry, color: boolean): string => {
  const tag = `[${e.tag}]`.padEnd(8);
  return color
    ? `${paint("2", e.time)} ${paint(COLORS[e.tag], tag)} ${e.alert ? paint("31", e.text) : e.text}`
    : `${e.time} ${tag} ${e.text}`;
};

/** Prints the last `since` relevant lines of each source, the lock and the busy state, then follows them all. */
export const watch = (opts: WatchOptions): Effect.Effect<void> =>
  pipe(
    Stream.fromEffect(start(opts.since)),
    Stream.flatMap(([s0, first]) =>
      Stream.concat(
        Stream.make(first),
        pipe(
          Stream.tick(POLL),
          Stream.mapAccumEffect(s0, (s) => poll(s)),
        ),
      ),
    ),
    Stream.flattenIterables,
    (s) => Option.match(opts.stopAfter, { onNone: () => s, onSome: (d) => Stream.interruptAfter(s, d) }),
    Stream.runForEach((e) => Console.log(formatEntry(e, opts.color))),
  );

import { Data } from "effect";

/** A file or directory could not be read or written. */
export class FsError extends Data.TaggedError("FsError")<{ readonly message: string }> {}

/** The lock file already exists (another client holds it or left it behind). */
export class LockExists extends Data.TaggedError("LockExists")<{}> {}

/** The client refuses to send: Fusion busy, lock held, Fusion not running, or bad usage. */
export class Refused extends Data.TaggedError("Refused")<{ readonly message: string; readonly exitCode: number }> {}

/** The MCP exchange failed before the script was sent (safe: nothing reached Fusion). */
export class McpSetupError extends Data.TaggedError("McpSetupError")<{ readonly message: string }> {}

/** The script was sent but no response came back (network error, client timeout): it may still run in Fusion. */
export class McpNoResponse extends Data.TaggedError("McpNoResponse")<{ readonly message: string }> {}

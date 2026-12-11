# fusion-kit

Claude Code plugin for scripting Autodesk Fusion through its local MCP server (`autodesk-fusion`, `http://127.0.0.1:27182/mcp`). Fusion runs MCP calls concurrently and a client that gives up does not stop a script, so a second call during a running one has crashed or deadlocked Fusion. The kit makes every call go through one locked client that first checks Fusion's own logs.

## What it does

- **Client** (`skills/fusion/scripts/fusion.js`): sends a TypeScript Fusion script or one MCP tool call. It refuses while a lock is held or Fusion's logs show a call, a drawing command or an AcCore prompt in progress. It takes a per-machine lock, tags the script with a run id, and keeps the lock as `possibly-running` when no response comes, so nothing is resent into a busy Fusion.
- **Hooks** (`hooks/hooks.json`, PreToolUse):
  - `mcp__autodesk-fusion__.*`: denies `fusion_mcp_execute`, `fusion_mcp_update` and any tool not on the allow list (they must go through the client); denies `fusion_mcp_read` and `fusion_mcp_electronics_read` while a lock exists or Fusion is busy.
  - `mcp__computer-use__.*`: denies clicks, typing, keys, drags, scrolls and menus into Fusion while the client lock exists or Fusion's logs show an MCP execute or read in progress; otherwise they pass, for work the MCP server cannot do. Open drawing commands and AcCore prompts do not block them. Screenshots always pass.
  - A hook never answers "allow": a call it lets through goes through the normal permission flow. A hook that cannot read its input or fails denies; a hook that cannot start (no `bun` on `PATH`) blocks the call with exit code 2. Every decision is appended to the audit log.
- **Skill** `fusion`: how to call Fusion safely, script conventions, drawing and CAM traps, and what to do when Fusion is busy, hung or crashed.

The matchers name the MCP server `autodesk-fusion`. If the Fusion MCP server is registered under another name, the hooks do not fire; change the matcher in `hooks/hooks.json` and the prefix in `hooks/fusion-mcp-guard.ts`.

## Install

The repository is its own marketplace, `fusion-kit-marketplace`: `.claude-plugin/marketplace.json` lists the plugin at `./`.

From GitHub:

```sh
claude plugin marketplace add gdanov/fusion-kit
claude plugin install fusion-kit@fusion-kit-marketplace
```

A GitHub marketplace is copied into Claude Code's plugin cache at install. To pick up a new release: `claude plugin marketplace update fusion-kit-marketplace`, then update the plugin; a release bumps `version` in `.claude-plugin/plugin.json`.

For local development, from a clone:

```sh
claude plugin marketplace add /path/to/fusion-kit
claude plugin install fusion-kit@fusion-kit-marketplace
```

A local-directory marketplace loads in place: hooks and the skill run the files in the clone, and edits take effect at the next session start or `/reload-plugins`.

Requirements: macOS, [Bun](https://bun.sh) on `PATH`, Autodesk Fusion with its MCP server enabled.

## Commands

```sh
bun skills/fusion/scripts/fusion.js <script.ts> [--ro] [--timeout <sec>]   # run a TypeScript Fusion script
bun skills/fusion/scripts/fusion.js --tool <name> '<json args>' [--timeout <sec>]
bun skills/fusion/scripts/fusion.js --status          # locks + busy state from Fusion's logs, no MCP call
bun skills/fusion/scripts/fusion.js --clear-lock      # remove locks the logs prove finished
bun skills/fusion/scripts/fusion.js --recover-prompt  # end the active command when a pending AcCore prompt is the only busy sign
bun skills/fusion/scripts/fusion.js --watch [--since <n>] [--no-color]   # follow logs, hook log, lock, busy state (for a human, until Ctrl-C)
```

Paths are relative to the plugin directory. The skill names the client `scripts/fusion.js`, relative to the skill directory, as the Agent Skills spec prescribes; Claude Code states the skill's base directory when it loads the skill, and the hooks' deny messages give the client's absolute path.

## Exit codes

| Code | Meaning |
| - | - |
| 0 | ok |
| 1 | script or tool error (a response was received) |
| 2 | usage |
| 3 | refused: Fusion busy or a lock held |
| 4 | Fusion not running, or the MCP session could not be opened (nothing sent) |
| 5 | no response: the run may still be going; lock kept as `possibly-running` |
| 6 | `--recover-prompt` sent but the AcCore prompt did not clear |
| 129 / 130 / 143 | client killed (SIGHUP / SIGINT / SIGTERM); lock kept as `possibly-running` |

## State

Fusion is one per machine, so the state is too: `~/Library/Caches/fusion-kit/` holds `fusion.lock`, the hook audit log `fusion-kit-hooks.log`, and `shot-<n>.png` images from MCP responses. The directory is created on first use.

## Environment variables

| Variable | Effect |
| - | - |
| `FUSION_KIT_MTEXT_ECHO_OK=1` | Opt-in, default off. A leftover MTEXT corner prompt after a finished MTEXT is not a busy reason (conditions in the skill, "MTEXT echo exemption"). The hooks read it from the agent's environment, not from the client command line. |
| `FUSION_KIT_STATE_DIR` | State directory instead of `~/Library/Caches/fusion-kit` (tests). |
| `FUSION_KIT_MCP_URL` | MCP endpoint, default `http://127.0.0.1:27182/mcp`. |
| `FUSION_KIT_TIMEOUT_SEC` | Default client timeout, 900 s. |
| `FUSION_KIT_RECOVER_WAIT_SEC` | How long `--recover-prompt` waits for the prompt to clear, 10 s. |
| `FUSION_KIT_LOG_DIR` | Fusion logs directory instead of the newest `logs/` under `FUSION_KIT_FUSION_DATA`. |
| `FUSION_KIT_FUSION_DATA` | Fusion data root, default `~/Library/Application Support/Autodesk/Autodesk Fusion 360`. |
| `NO_COLOR` | `--watch` prints without colors. |
| `FUSION_KIT_PROCS`, `FUSION_KIT_FRONTMOST`, `FUSION_KIT_WATCH_MS`, `FUSION_KIT_WATCH_POLL_MS` | Test-only overrides for process detection, the frontmost app, and `--watch` timing. |

## How the scripts find effect

The sources (`cli/`, `lib/`, `hooks/`) use `effect` 3.21.4. Hooks and the skill run bundles that include it: `dist/fusion-mcp-guard.js`, `dist/computer-use-guard.js` and `skills/fusion/scripts/fusion.js`. They import only Bun and Node built-ins, so they need no `node_modules`, no install and no network, wherever the plugin is loaded from or copied to. Without a bundle, a copy with no `node_modules` would resolve `effect` from any `node_modules` above it, or let Bun's auto-install fetch the latest version, ignoring `package.json` and `bun.lock`.

## Develop

```sh
bun install --frozen-lockfile
bun run build       # after any change under cli/, lib/ or hooks/, and after a version bump
bun test            # no Fusion needed
bun run typecheck
```

`test/plugin.test.ts` fails when a bundle is out of date, checks that the bundles import only built-ins, and runs `--status`, a script against a fake MCP server, and both `hooks.json` commands from a copy of the plugin without `node_modules`.

## Known limits

- macOS only: process detection uses `pgrep`, the frontmost app comes from `lsappinfo`, and the log paths are the macOS ones.
- Busy detection reads Fusion's logs. A Fusion hang that the logs do not show is not detected. AppLogFile lines appear about 1 s after the call they log.
- The lock is a file per machine. Two clients that pass the busy check at the same moment cannot both take it (`O_EXCL`).
- A window selection the user drags in the drawing canvas shows the same AcCore prompt as a stuck command, so the client can report busy while the user works.
- `--recover-prompt` (`terminateActiveCommand`) did not clear the MTEXT corner prompt on a live Fusion.

## License

MIT, see [LICENSE](LICENSE).

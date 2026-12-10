# fusion-kit

A Claude Code plugin for scripting Autodesk Fusion through its local MCP server. The repo is its own marketplace (`fusion-kit-marketplace`): `.claude-plugin/marketplace.json` lists the plugin at `./`, and `.claude-plugin/plugin.json` carries `version`. README.md describes the behaviour, install and environment variables.

- **Source:** `cli/`, `lib/`, `hooks/*.ts`. The plugin runs bundles (`dist/*.js`, `skills/fusion/scripts/fusion.js`) built from them with `effect` inlined.
- **Build:** run `bun run build` after any source edit. `test/plugin.test.ts` fails when a bundle is older than its source.
- **Bundles are committed:** the installed plugin runs without `node_modules` (a GitHub install is a copy in the plugin cache with no install step).
- **Gate:** `bun test` (no Fusion needed) and `bun run typecheck`; `claude plugin validate .` after manifest changes.
- **Release:** bump `version` in `.claude-plugin/plugin.json`, then `bun run build` (the client bundles the version); installs are snapshots at the installed version.
- **Scripts are TypeScript run with bun.** Temp files go in `.temp/` (gitignored); the tests put their fixtures in `.temp/test/`.
- **Docs:** no hard-wrapped paragraphs in Markdown.

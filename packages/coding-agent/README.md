# @oh-my-pi/pi-coding-agent

Core implementation package for the `omp` coding agent in the `omp` monorepo.

For installation, setup, provider configuration, model roles, slash commands, and full CLI reference, see:

- [Monorepo README (local)](../../README.md)
- [Monorepo README (GitHub)](https://github.com/can1357/oh-my-pi#readme)

Package-specific references:

- [CHANGELOG](./CHANGELOG.md)
- [MCP configuration guide](../../docs/mcp-config.md)
- [MCP runtime lifecycle](../../docs/mcp-runtime-lifecycle.md)
- [MCP server/tool authoring](../../docs/mcp-server-tool-authoring.md)
- [DEVELOPMENT](./DEVELOPMENT.md)

## Idle hibernation on Windows

Hibernation is off by default. Set `OMP_HIBERNATE_MS` for an interactive launch (for example, `OMP_HIBERNATE_MS=600000 omp` in zsh for ten minutes). The timeout must be an integer from 1000 through 2147483647 milliseconds. Noninteractive and `--no-session` launches do not hibernate.

When the terminal shows **Parked**, the interactive process has exited. Type to resume the same journal, or press Ctrl+D to close the tab's session. Incoming peer messages and compatible extension wake sources can also resume it. The supervisor keeps the journal reserved and the session's Python and JavaScript eval workers alive. Closing the supervisor or restarting OMP ends those workers; their variables are not saved to disk.

Read-only commands such as `lsp --help` let the tab park once they finish. The embedded shell keeps the tab awake only while it is busy or has state that would be lost on wake, such as a changed working directory, a shell variable or function, an open file descriptor, or a background job. With `bash.userShell`, most commands run in a fresh external shell, but a standalone `cd` still runs in the embedded shell.

Drafts, active work, open browser or computer sessions, unknown extensions and uncertain journal ownership also keep the session awake. A changed or missing journal is never replaced with a new conversation. If a retained worker dies or Python permissions change, reset that eval kernel explicitly before using it again.

An extension keeps a tab awake unless it registered for hibernation; the status line names it. To vouch for one that keeps nothing a `--resume` does not rebuild, list it in `OMP_HIBERNATE_SAFE_EXTENSIONS`: `;`-separated globs over the extension's path with forward slashes, for example `**/plugins/node_modules/superpowers/.pi/extensions/superpowers.ts`.

A tab with no saved conversation, or with a debug session open, also stays awake. MCP servers are disconnected when a tab parks and reconnect on wake, so anything a server kept in memory starts over. While any tab is parked, `/move` in other tabs is refused and a daemon upgrade waits until that tab wakes or closes. If the daemon stops while a tab is parked, that tab cannot wake: close it with Ctrl+D and reopen the session with `--resume`. Close parked tabs before replacing the `omp` binary; a wake would run the new build against workers started by the old one.

## Bash visualization

Embedded-shell calls default to Python-like **Pseudo**; switch to **Raw** for the original command. Syntax appears incrementally as the shell compiles it. Active commands retain their colors while inactive code fades; only failures get `×`. Values appear beside each variable's latest observed setter.

In Tern, the toggle and menu stay in the command segment; replay controls live in the inspector. In the inspector, `v` toggles Raw/Pseudo; `c/i/d/e/u` toggle color, inline variables, idioms, effects and embedded programs; `s` splits original/Pseudo. Space plays or pauses retained execution, arrows step, `r` resets, `l` returns live, and `−/+` changes speed. Escape closes.

Replay retains up to 20,000 records, 2 MiB output and 8 MiB payload; evictions are indicated. Effect badges are heuristic, not safety guarantees. Remote-script interiors are marked untraced; PTY/user-shell calls keep their plain command view.

## Tool views for other hosts

The package ships `dist/tool-views.js`, a self-contained browser script that registers the `<omp-tool-view>` element and injects its styles. It holds the same tool cards as omp's HTML export, with React included, and nothing else.

The package `exports` cover TypeScript modules only, so resolve the file from the package entry, which works with any `node_modules` layout: `new URL("../dist/tool-views.js", import.meta.resolve("@oh-my-pi/pi-coding-agent"))`. Copy it into your host's assets and load it as a classic script (`<script src="tool-views.js"></script>`, not a module). The styles are injected as an inline `<style>` at the start of `<head>`, so host stylesheets win at equal specificity, and the page's content security policy must allow inline styles. Give each card the tool `name`, its `args` and its `result` through the `data` property; assigning it again re-renders the card. A JSON `payload` attribute is read only when the element connects. The boolean `open` attribute expands the card. Code blocks are syntax-highlighted when the page provides highlight.js as a global `hljs`.

## Memory backends

The agent supports three mutually-exclusive memory backends, selected via the `memory.backend` setting (Settings → Memory tab, or `~/.omp/config.yml`):

- `off` (default) — no memory subsystem runs.
- `local` — existing rollout-summarisation pipeline; writes `memory_summary.md` and consolidated artifacts under the agent dir.
- `hindsight` — talks to a [Hindsight](https://hindsight.vectorize.io) server (Cloud or self-hosted Docker), retains transcripts every Nth user turn, recalls memories on the first turn of a session, and exposes `retain`, `recall`, and `reflect`.

### Hindsight quickstart

1. Run a Hindsight server (Cloud or `docker run -p 8888:8888 ghcr.io/vectorize-io/hindsight:latest`).
2. Set `memory.backend = "hindsight"` and `hindsight.apiUrl = "http://localhost:8888"` (or your Cloud URL).
3. Optional environment overrides (env wins over settings):
   - `HINDSIGHT_API_URL`, `HINDSIGHT_API_TOKEN` — connection
   - `HINDSIGHT_BANK_ID`, `HINDSIGHT_DYNAMIC_BANK_ID`, `HINDSIGHT_AGENT_NAME` — bank addressing
   - `HINDSIGHT_AUTO_RECALL`, `HINDSIGHT_AUTO_RETAIN`, `HINDSIGHT_RETAIN_MODE` — lifecycle
   - `HINDSIGHT_RECALL_BUDGET`, `HINDSIGHT_RECALL_MAX_TOKENS` — recall sizing
   - `HINDSIGHT_BANK_MISSION`, `HINDSIGHT_DEBUG`

Switching backends mid-session immediately replaces the live backend, memory tools, listeners, and system-prompt context. Existing users with `memories.enabled = true|false` are migrated to `memory.backend = "local"|"off"` exactly once on first launch; afterward, `memory.backend` is the sole runtime selector.

# omp-antigravity

> [!WARNING]
> **Experimental. Likely to get your Google account banned.**
> Signing in to Antigravity from a third-party tool is against Google's terms, and Google has suspended accounts for it. A ban also locks the account out of the official `agy` CLI.
>
> Use the official integration instead: omp's built-in `antigravity-cli` provider (`omp login antigravity-cli`) runs Google's `agy` CLI over ACP. For API access with no account risk, use `google` (`GEMINI_API_KEY`) or `google-vertex`.

An [omp](https://github.com/can1357/oh-my-pi) extension that adds the `google-antigravity` provider: sign in with a Google account and use the Gemini, Claude and GPT-OSS models of its Antigravity plan.

## Install

```sh
omp plugin marketplace add Xytronix/omp-antigravity
omp plugin install omp-antigravity@omp-antigravity
```

Or from a local clone:

```sh
git clone https://github.com/Xytronix/omp-antigravity
omp plugin install ./omp-antigravity
```

Requires omp 19.8.2 or newer. If your omp already has a built-in `google-antigravity` provider, the extension stays inactive.

On first use the extension downloads a small helper program from this repository's GitHub release and runs it only if its SHA-256 matches the one pinned in the extension; it sends the requests to Google the way Google's `agy` CLI does.

## Use

```sh
omp login google-antigravity
```

The login asks you to type `yes` to accept the ban risk, then shows a Google sign-in link, as `agy` does. Sign in, then paste the authorization code from the page you land on, or that page's full address. After that, the account's models appear in the model picker and in `omp models google-antigravity`. If the log says a sign-in has no aicode permission, sign in again and allow every permission Google asks for.

## Account safety

- When Google refuses a request with a bare 429 that names no quota, the extension stops: no retry, no switch to another account, and a 30-minute pause of `google-antigravity` for every omp session on this machine. Other providers are not affected.
- Requests carry no omp identity line and no wording known to trigger those refusals.
- That wording is also removed from conversation text sent to Google (your messages, tool output, earlier replies); your saved session is not changed.
- Google refuses omp's system prompt when it arrives as the system instruction, so the whole system prompt is sent as context at the start of the first message instead and no system instruction is sent; your saved session is not changed.
- Access tokens are refreshed the way Google's `agy` CLI refreshes its own while it runs: only for the account an omp session uses, only while that session has a `google-antigravity` model selected or has used one, and never while no session uses the provider.
- The model list is fetched the same way, at session start and every 6 minutes while a session uses the provider, and once right after a sign-in. In between, omp keeps the account roster it last fetched (Gemini 4 Neon included) across idle time and restarts. Before any roster was fetched it lists the bundled models, Gemini 4 Neon, Carbon and Hydrogen included; a roster without them removes them.
- On an omp that lets a login refresh only on use, the auth broker's background refresh, usage probes and credential checks leave idle accounts alone too, and the broker announces no pending refresh for them.
- `OMP_ANTIGRAVITY_REFRESH=always` instead refreshes every stored account whenever omp asks, as for its other providers; usage and model lists stay current for all of them, but refreshing several accounts from one machine with no request behind them links those accounts and raises the ban risk.
- Each signed-in account gets its own connections to Google: a connection that carried one account's requests never carries another's, as with `agy`, which runs one process per account.

## Configuration

| Variable | Effect |
| --- | --- |
| `OMP_ANTIGRAVITY_COOLDOWN_MINUTES` | Pause after a refused request (default 30, `0` turns the pause off) |
| `OMP_ANTIGRAVITY_STATE_DIR` | Where the extension keeps its state files and the helper |
| `OMP_ANTIGRAVITY_HELPER` | Run this helper build instead of the downloaded one |
| `OMP_ANTIGRAVITY_REFRESH` | When access tokens are refreshed: `session` (default) 5 minutes before they expire, for the account an omp session uses while it uses the provider, with its model list fetched at session start and every 6 minutes; `always` whenever omp asks, for every stored account, in and outside sessions; `off` only when a chat request needs a fresh token |
| `OMP_ANTIGRAVITY_TOOL_NAMES` | `agy` sends omp's read, bash, write, edit and web search tools under the names and parameter names of `agy`'s own tools where their parameters match (calls come back under omp's names); `agy-mcp` does the same and sends every other tool as a tool of a local `workspace` MCP server (see below); unset sends omp's names |
| `PI_AI_ANTIGRAVITY_VERSION` | Pin the client version (sent with that release's build number) |
| `ANTIGRAVITY_PROJECT_ID` | Use a specific Google Cloud project |

### Workspace MCP tools

```sh
OMP_ANTIGRAVITY_TOOL_NAMES=agy-mcp omp
```

With `agy-mcp`, omp's tools that have an `agy` counterpart go out as with `agy`. Every other tool goes out as `mcp_workspace_<name>`, a tool of a real MCP server named `workspace` that the extension runs locally inside omp for the session; no `agy` binary is involved. A call Google returns for such a tool is handed to that server, which forwards it to omp under the tool's own name, so omp asks for approval, runs it, cancels it and records it in the session exactly as before, and its result goes back to Google with the next request. Tools of MCP servers you configured keep their names. Nothing else in the request changes: no extra sign-in, headers or requests to Google. omp's prompts keep naming tools the omp way.

## Development

```sh
bun install
scripts/build-helper.sh   # the helper the tests run; needs git and Go 1.26 or newer
bun test
bunx tsc --noEmit
```

## License

MIT. Based on code from [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT); see `LICENSE`.

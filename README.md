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

Requires omp 19.4.9 or newer. If your omp already has a built-in `google-antigravity` provider, the extension stays inactive.

## Use

```sh
omp login google-antigravity
```

The login asks you to type `yes` to accept the ban risk, then opens Google's sign-in page. After that, the account's models appear in the model picker and in `omp models google-antigravity`.

## Account safety

- When Google refuses a request with a bare 429 that names no quota, the extension stops: no retry, no switch to another account, and a 30-minute pause for every omp process on the machine.
- Requests carry no omp identity line and no wording known to trigger those refusals.
- That wording is also removed from conversation text sent to Google (your messages, tool output, earlier replies); your saved session is not changed.

## Configuration

| Variable | Effect |
| --- | --- |
| `OMP_ANTIGRAVITY_COOLDOWN_MINUTES` | Pause after a refused request (default 30, `0` turns the pause off) |
| `OMP_ANTIGRAVITY_STATE_DIR` | Where the extension keeps its state files |
| `PI_AI_ANTIGRAVITY_VERSION` | Pin the client version |
| `ANTIGRAVITY_PROJECT_ID` | Use a specific Google Cloud project |

## Development

```sh
bun install
bun test
bunx tsc --noEmit
```

## License

MIT. Based on code from [oh-my-pi](https://github.com/can1357/oh-my-pi) (MIT); see `LICENSE`.

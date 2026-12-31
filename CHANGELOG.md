# Changelog

## 0.1.27

- On omp 19.8.12 or newer, the web search tool can search with Google through the account: sessions on any of its models use it, and `modelRoles.web` can name one.
- Speech to text with `gemini-3-flash-transcribe` and `gemini-2.5-flash-transcribe`, for dictation and omp's transcription route. Needs an omp that hands extensions the audio; on others the models are not listed. Where omp's media tool does not hand over the audio, it fails with these models and sends nothing.
- With several accounts signed in, each request goes to the account with the most allowance left for its model family, and a spent family pauses only that family on that account. Needs an omp that lets extensions rank accounts.
- `PI_PROXY_GOOGLE_ANTIGRAVITY` and `PI_PROXY` route this provider's requests, as they do for omp's own providers.
- A session on any of the account's models finds its image model, and omp may pass on image links instead of the image data where an omp supports that.
- Chat requests carry agy's headers only, whatever headers the running omp adds to requests of other providers.
- The log names once what the running omp is too old for.
- The helper builds are unchanged.

## 0.1.26

- New Gemini models that Google lists once per thinking level now show up as one model with the right effort levels as soon as your account gets them, without waiting for an extension update.
- The log names, once per run, Gemini entries that could not be grouped this way and thinking levels the extension does not know.
- The helper builds are unchanged.

## 0.1.25

- Sign-in works as `agy` 1.6.1's own: Google redirects to Antigravity's page instead of a local port on 127.0.0.1, and you paste the authorization code shown there, or that page's full address, back into omp. The sign-in link has agy's endpoint, parameter order and scopes (`openid` included), and the code exchange goes out as agy sends it. The account email comes from the sign-in itself, so no separate userinfo request is made.
- Logins record the permissions Google granted. A login without the `aicode` permission, which agy's sign-in has and Antigravity Remote Agents require, is reported once in the log with a request to sign in again; older logins are checked the next time their token is refreshed, with no extra request.
- Token requests never ask for a narrower scope, so a refreshed token keeps every permission of the login.
- The helper builds are unchanged.

## 0.1.24

- New opt-in `OMP_ANTIGRAVITY_TOOL_NAMES=agy-mcp`: omp tools with an `agy` counterpart go out as with `agy`, and every other tool goes out as `mcp_workspace_<name>`, a tool of a local `workspace` MCP server the extension runs inside omp. Calls still run in omp with its approvals, cancellation and session history, and tools of MCP servers you configured keep their names. omp's prompts keep naming tools the omp way in this mode.
- Unset and `agy` behave as before. The helper builds are unchanged.

## 0.1.23

- The helper's handshake test ignores the encrypted-client-hello cipher suite, which Go picks at random per connection like agy does; 0.1.22's check failed on some runs. The helper builds are the same as 0.1.22's.

## 0.1.22

- The helper is built with the Go release agy 1.6.1 is built with, so its TLS handshake matches agy 1.6.1's byte for byte again. agy 1.6.1 changed its handshake from 1.5.26 (an extra encrypted-client-hello extension, a different key share and group order); the previous helper still sent 1.5.26's.
- Each signed-in account gets its own connections to Google inside the helper: a connection that carried one account's requests is never reused for another's. Requests without a token keep sharing one pool, and an account's idle connections close after 90 seconds as before.
- Chat requests follow agy 1.6.1's, compared key by key against requests captured from it: no tool mode when the tool choice is left to the model (Claude included), no `anthropic-beta` header on Claude thinking models, no `enabledCreditTypes` on paid plans, call ids first in function calls and their results, tool results sent as a turn of their own the way agy sends them, and `last_execution_id` only on a new user turn. The session id is random per conversation, never derived from its first message. Two differences stay on purpose: `requestType` is not sent and the system prompt travels in the first message, since both drew refusals.
- Image requests are the ones agy 1.6.1 sends for its image tool: a single `generateContent` call with `requestType: "image_gen"`, the prompt before any input images, and no system instruction, safety settings or response modalities. The prompt gets the same wording rewrite as chat text.
- New `OMP_ANTIGRAVITY_TOOL_NAMES=agy`: omp's read, bash, write, edit and web search tools go to Google under the names and parameter names of agy's own tools (`read_file`, `run_command`, `write_file`, `edit_file`, `search_web`) where their parameters match, and calls come back under omp's names. Tools without a counterpart (grep, find, fetch, image generation and the like) keep omp's names. Off by default.
- `PI_AI_ANTIGRAVITY_SUBCLIENT=hub` is gone: the Antigravity app identity it sent was never checked against a capture. Requests always identify as the agy CLI.

## 0.1.21

- Requests claim only agy releases whose build number was read from the released binary, and always with that release's own number. When agy's update feed names a newer release, the newest known one is sent (noted once in the log) until an update of the extension adds it, instead of the new version with the old build number. `PI_AI_ANTIGRAVITY_VERSION` now sends the build number of the pinned release.
- The helper builds are unchanged.

## 0.1.20

- Two omp processes signed in to different accounts no longer drop each other's model details from the shared `models.json`: each records its account into the file as it is on disk, under a short lock, instead of rewriting it from the copy it read at start. The cooldown file is updated the same way.
- On an Intel Mac (or under Rosetta) requests report `arch=amd64` and follow the `darwin_amd64` agy release, matching the helper build that runs, instead of claiming `arm64`.
- An image request no longer fetches the account's model list first: it uses the image model the stored list names and fetches the list only when that model is not found, or for a configured endpoint.
- A refused quota check (401, 403 or 429) is no longer followed at once by a second request for the same account. A 429 that names no quota pauses the provider as it does for chat; other refusals end that account's check only. The fallback to the model list remains for endpoints without the quota summary.
- Usage checks and sign-in resolve the current agy version before their first request, so a new process no longer sends the pinned version first and the current one after.
- omp 19.8.4 loads the provider again: it stopped with "this omp lacks @oh-my-pi/pi-ai/providers/google-shared#mapStopReasonString" and registered no google-antigravity models. Tested with omp 19.8.4; omp 19.8.2 still works.
- The helper builds are unchanged.

## 0.1.19

- Gemini 4 Neon, Gemini 4 Carbon and Gemini 4 Hydrogen are listed from the first start, as omp's antigravity-cli lists them, with the context, output limit, efforts and prices of omp's Gemini rows. Once your account's roster is fetched it decides: on a plan without them they disappear from the list.
- Right after a sign-in (`/login google-antigravity` or `omp login google-antigravity`) the new account's model list is fetched once, as agy fetches it after sign-in, so its models are listed at once. If that fetch fails, the sign-in still succeeds.
- A saved session or `--model` on one of these models now starts on a machine that never fetched a roster, where it failed with "Could not restore model" or "Model not found".
- The helper builds are unchanged.

## 0.1.18

- The model list keeps the models your account's roster last listed (Gemini 4 Neon, Carbon and the like) while no session may fetch it: after a session ends, while omp sits idle, after a restart, or once the token has expired. It no longer falls back to the bundled list until a session uses the provider again, and nothing extra is sent to Google; the next roster a session fetches replaces it.
- A subagent no longer cuts its parent session out of the model list refresh when it ends, so later subagents still find the parent's model, for example `google-antigravity/gemini-4-neon` after an idle hour.
- The helper builds are unchanged.

## 0.1.17

- On an omp that lets a login refresh only on use, google-antigravity accounts are refreshed only behind a request that uses them: the auth broker no longer refreshes idle accounts in its background sweep or announces a refresh for them, and usage probes and credential checks use the token an account has. `OMP_ANTIGRAVITY_REFRESH=always` keeps omp's eager refresh. Older omp releases ignore the setting.
- The helper builds are unchanged.

## 0.1.16

- `omp -p` and other one-shot runs no longer stop with "the event loop drained" while the network helper starts or a request to Google is still waiting for its answer, for example when Google cannot be reached. omp stays running until the answer or the error arrives, and can still exit once nothing is outstanding.
- The helper builds are unchanged.

## 0.1.15

- The model list request names no plan tier and no request id, only the project, as agy 1.6.1 sends it. Accounts whose stored tier is not their paid plan (Google AI Pro and Ultra sign-ins report `free-tier` or `standard-tier` there) were given the roster of that tier, so paid models such as Gemini 4 Neon and Gemini 4 Carbon were missing.
- Models the account's roster marks internal are listed, as agy lists them. Models it marks unavailable on the account's plan stay hidden.
- The offline fallback agy CLI version is 1.6.1. It applies only when the update manifest cannot be reached.
- The helper builds are unchanged.

## 0.1.14

- The extension loads again in the compiled omp binary installed from the plugin marketplace, where 0.1.12 and 0.1.13 failed with "Cannot find package '@oh-my-pi/pi-ai'". It still loads when omp runs from source on Bun 1.5.
- The helper builds are unchanged.

## 0.1.13

- Gemini Helium is one model with Low, Medium, High and Extra High effort, priced as Google lists it ($1.50 input, $7.50 output per 1M tokens), instead of six separate unpriced entries.
- Nano Banana 3 is listed as an image model.
- Regression tests for the omp 19.8.2 stream and image changes, contributed by @nszceta (#1).
- The helper builds are unchanged.

## 0.1.12

- The extension also loads when omp runs on Bun 1.5, where 0.1.11 failed with "Export named 'streamSimple' not found".
- The helper builds are unchanged.

## 0.1.11

- Works with omp 19.8.2, which is now the minimum. On 19.8.2 the extension no longer refuses to load with "this omp lacks @oh-my-pi/pi-ai/utils/stream-markup-healing#StreamMarkupHealing".
- An older omp gets one error line naming its version, and the provider is not registered.
- Tool parameters carrying omp's `x-omp-path` annotation no longer reach Google, which rejects the unknown field.
- Thanks to @nszceta, who sent the same port in #1.
- The helper builds are unchanged.

## 0.1.10

- The Go helper builds are attached to this release again, so the helper version matches the extension version. The builds are unchanged.
- The plugin marketplace entry reports the current version.

## 0.1.9

- The offline fallback client versions are refreshed to the current releases: hub 2.41.3 and agy CLI 1.6.0. They apply only when the update manifest cannot be reached.

## 0.1.8

- The whole system prompt is now sent as context at the start of the first user message, and no system instruction is sent. Google matches the wording behind its bare 429 refusals only in the system instruction, and refused omp's system prompt there at any size while the same text passes in a message. Saved sessions are unchanged.
- `OMP_ANTIGRAVITY_SYSTEM_PROMPT_LIMIT` is removed: the size-based move of the project context it controlled is replaced by the above.

## 0.1.7

- Access tokens are now refreshed automatically, as Google's agy CLI refreshes its own while it runs: while an omp session has a `google-antigravity` model selected or has used one, the account that session uses is refreshed 5 minutes before Google's expiry, idle or not, and its model list is fetched at session start and every 6 minutes. Nothing is sent for other stored accounts, after the session ends, or while no session uses the provider.
- Model discovery in a session that uses the provider uses that session's login, project and tier included.
- `OMP_ANTIGRAVITY_REFRESH` chooses when tokens are refreshed: `session` (the default above), `always` (as omp's other OAuth providers: every stored account whenever omp asks, usage display and model discovery included, at a higher ban risk) or `off` (only when a chat request needs a fresh token). It replaces `OMP_ANTIGRAVITY_DISCOVERY_REFRESH`.
- No token is refreshed while the provider is paused after a refused request.

## 0.1.6

- Every request to Google (sign-in, token refresh, account email lookup, chat, model discovery, usage, image generation and the client version check) is now sent by a small helper program that uses Go's HTTP client configured as Google's agy CLI configures its own. On the wire these requests match agy's: the same TLS handshake, HTTP version, headers in the same order, form field order, userinfo endpoint, and reused connections.
- Proxies come from `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` (including IP ranges), read exactly as agy reads them; omp's own proxy and CA settings no longer apply to this provider.
- The helper is downloaded once from this extension's GitHub release on first use and runs only if it matches the SHA-256 pinned in the extension; without it nothing is sent. `OMP_ANTIGRAVITY_HELPER` runs a local build instead (`scripts/build-helper.sh`).
- When the helper is missing, not published for your platform, or fails its checksum, the error says that nothing was sent, names the release file it expected, and points to `OMP_ANTIGRAVITY_HELPER` for a local build.
- By default, model discovery sends nothing and never refreshes an access token; the bundled or cached model list stays.
- `OMP_ANTIGRAVITY_DISCOVERY_REFRESH=1` (or `true`) fetches the account's model list from Google in omp sessions, using the project and tier of your stored login. An access token that has expired or expires within a minute is refreshed first through omp, which saves the new token. Nothing is sent while the provider is paused after a refused request.

## 0.1.3

- A system prompt over 30,000 characters, which Google refuses with the same bare 429, now has its project context (context files, workspace tree, skills list) sent at the start of the first user message instead; `OMP_ANTIGRAVITY_SYSTEM_PROMPT_LIMIT` changes the limit and `0` turns this off. Saved sessions are unchanged.

## 0.1.2

- The model labels on each request now report every model used earlier in the conversation, as Google's agy CLI does, not only the current one.
- The wording known to trigger refused requests is also removed from conversation text sent to Google (messages, tool output, earlier replies); saved sessions are unchanged.
- The tool-docs sentence of older omp prompts (`Read xd://<tool> for full docs + JSON schema before first use.`), which on its own draws a refused request, is reworded before it is sent.

## 0.1.1

First release. EXPERIMENTAL: using it is likely to get the Google account banned.

- `google-antigravity` provider: OAuth sign-in, chat, model discovery, usage, and image generation.
- A 429 that names no quota is never retried or moved to another account, and pauses the provider for 30 minutes across omp processes.
- Outgoing prompts drop the RFC 2119 keyword citation and omp's identity sentence.
- Requests identify as Google's agy CLI; `PI_AI_ANTIGRAVITY_SUBCLIENT=hub` selects the Antigravity IDE identity.
- Requests go only to daily-cloudcode-pa.googleapis.com, the host Google's agy CLI uses.
- Tested with omp 19.4.9.

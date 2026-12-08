# Changelog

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

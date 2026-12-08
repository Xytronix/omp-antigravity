# Changelog

## 0.1.1

First release. EXPERIMENTAL: using it is likely to get the Google account banned.

- `google-antigravity` provider: OAuth sign-in, chat, model discovery, usage, and image generation.
- A 429 that names no quota is never retried or moved to another account, and pauses the provider for 30 minutes across omp processes.
- Outgoing prompts drop the RFC 2119 keyword citation and omp's identity sentence.
- Requests identify as Google's agy CLI; `PI_AI_ANTIGRAVITY_SUBCLIENT=hub` selects the Antigravity IDE identity.
- Requests go only to daily-cloudcode-pa.googleapis.com, the host Google's agy CLI uses.
- Tested with omp 19.4.9.

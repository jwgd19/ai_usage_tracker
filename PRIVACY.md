# Privacy & Data Boundary

Local scanning and reporting run offline. The extension uses your authenticated browser to request ChatGPT and Google activity history. Chat data and Gemini activity snippets may be processed transiently in memory for filtering and hashing. Local scanning also hashes Antigravity input events in memory to detect copied history. No third-party telemetry is used.

## What Is Recorded Locally
- **Timestamps (UTC ms)**: When a user-initiated turn or coding-agent response occurred.
- **Provider & Source**: `gpt` / `gemini` and `gpt_codex` / `gpt_web` / `gemini_antigravity` / `gemini_web`.
- **Model name** (when present in local logs or metadata, e.g. `gpt-sample-model`, `gemini-sample-model`).
- **Numeric Token Counts** (coding agents only): `input_uncached`, `input_cached`, `output`, `reasoning`.
- **Irreversible Hashes**: SHA-256 hashes of relative file names, session IDs, or in-memory turn fingerprints for idempotent deduplication.
- **Sync Metadata (`sync_runs`)**: Sync timestamps, status (`ok` / `auth_required` / `error`), added/seen/skipped counts, coverage checks and short error codes. Incomplete runs use error status with a partial_ code.

## What the tracker excludes from bridge payloads, database and reports
- Chat prompts, user messages, assistant replies, or code snippets.
- Model thinking / reasoning text or tool call arguments/outputs.
- Webpage titles, conversation URLs, raw conversation/message IDs, cookies, or login credentials.
- Local absolute file paths, workspace paths, usernames, Google account indices in repo code, or account identifiers.

## Browser storage

The extension stores connection settings, a sync summary and numeric Gemini diagnostics (including the oldest activity timestamp), pagination flags and short error codes locally. While scrolling, a recovery checkpoint contains only hashed event IDs, timestamps and sync metadata. Accepted checkpoints are cleared. Failed uploads may remain queued. Raw page text, URLs and exception messages from the activity collector are excluded from diagnostics.

## Local Loopback Bridge Security (V2)
- Listens strictly on `127.0.0.1` (default port `47831`, never `0.0.0.0`).
- Protected by a locally generated 256-bit random Bearer token (`bridge.token`, ignored by Git); rejects tokens passed in URL query strings.
- Rejects non-`chrome-extension://` browser origins.
- Enforces a strict payload field allowlist and rejects any request containing unexpected or text-bearing fields (`400 Bad Request`).

## Offline Report Security
- Exported `report.html` files embed a strict Content Security Policy (`default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;`), blocking all outbound network connections.

## Test Isolation
- All automated tests run exclusively against synthetic temporary files created under the OS temp directory and never read or modify user logs or the main database.

# Privacy & Data Boundary

AI Usage Tracker runs **100% locally and offline** on your machine. It has zero external dependencies and makes zero network requests.

## What Is Recorded
- **Timestamps (UTC ms)**: When a user-initiated turn or model response occurred.
- **Provider & Source**: `gpt` / `gemini` and `gpt_codex` / `gpt_web` / `gemini_antigravity` / `gemini_web`.
- **Model name** (when present in local logs, e.g. `gpt-sample-model`, `gemini-sample-model`).
- **Numeric Token Counts** (coding agents only): `input_uncached`, `input_cached`, `output`, `reasoning`.
- **Irreversible Hashes**: SHA-256 hashes of relative file names and session IDs for deduplication and incremental cursor tracking.
- **Web Heartbeats** (V2): Minute-level timestamps, site name, active tab count, and extension version to mark monitoring coverage gaps.

## What Is NEVER Collected, Stored, or Exported
- Chat prompts, user messages, assistant replies, or code snippets.
- Model thinking / reasoning text or tool call arguments/outputs.
- Webpage titles, conversation URLs, conversation IDs, cookies, or login credentials.
- Local absolute file paths, workspace paths, usernames, or account identifiers.

## Offline Report Security
- Exported `report.html` files embed a strict Content Security Policy (`default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'`), blocking all outbound network connections.

## Test Isolation
- All automated tests run exclusively against synthetic temporary files created under the OS temp directory and never read or modify user logs or the main database.

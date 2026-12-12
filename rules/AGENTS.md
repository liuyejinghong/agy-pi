# External Relay Review Routing

When performing any of the following tasks, load the `relay-review` skill and invoke `~/.gemini/config/plugins/agy-relay/bin/agy-relay.mjs`:

- **Independent adversarial plan review** for non-trivial architecture, migration, or multi-module plans.
- **Breaking a 2-round bug loop** when two fix attempts have failed and a fresh read-only second opinion is needed.
- **Post-gate high-risk code review** on security, concurrency, data-loss, or financial/state-integrity changes.
- **Closed-book external model benchmarks** comparing enabled Pi / OpenCode / ZCode / Codex models on a controlled task directory.

Constraints:

- Daily reviews run **read-only** via the user's configured `defaultReviewer` in `~/.config/agy-relay/profiles.json` (or legacy `~/.config/agy-pi/profiles.json` prior to `migrate-data`).
- Do **not** delegate routine coding edits to external models unless the user explicitly asks; when the user asks to delegate to a resumable external Worker, load the `relay-worker` skill.
- Never hardcode personal model IDs, channel names, or home paths in prompts or committed files; let `agy-relay` resolve `defaultReviewer` / `defaultWorker` dynamically.
- Never pass short `--timeout-sec` caps (e.g. `300`) to `agy-relay review`, `exec`, `bench`, or `worker`; let them run with the default no-timeout (`0`) so deep multi-turn tasks finish naturally.

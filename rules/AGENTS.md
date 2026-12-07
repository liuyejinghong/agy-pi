# External Pi Review Routing

When performing any of the following tasks, load the `pi-review` skill and invoke `~/.gemini/config/plugins/agy-pi/bin/agy-pi.mjs`:

- **Independent adversarial plan review** for non-trivial architecture, migration, or multi-module plans.
- **Breaking a 2-round bug loop** when two fix attempts have failed and a fresh read-only second opinion is needed.
- **Post-gate high-risk code review** on security, concurrency, data-loss, or financial/state-integrity changes.
- **Closed-book external model benchmarks** comparing enabled Pi models on a controlled task directory.

Constraints:

- Daily reviews run **read-only** via the user's configured `defaultReviewer` in `~/.config/agy-pi/profiles.json`.
- Do **not** delegate routine coding edits to external Pi models unless the user explicitly asks; when the user asks to delegate to a resumable external Worker, load the `pi-worker` skill.
- Never hardcode personal model IDs, channel names, or home paths in prompts or committed files; let `agy-pi` resolve `defaultReviewer` / `defaultWorker` dynamically.
- Never pass short `--timeout-sec` caps (e.g. `300`) to `agy-pi review`, `exec`, `bench`, or `worker`; let them run with the default no-timeout (`0`) so deep multi-turn tasks finish naturally.

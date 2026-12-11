# HaoCode bridge

This package is the PHP execution boundary used by Hao Work. `worker.php` reads one JSON request from stdin, streams JSON-lines events to stdout, and exits after the HaoCode run or interrupt continuation completes.

Development can use `HAOWORK_HAOCODE_AUTOLOAD=/path/to/hao-code/vendor/autoload.php`. Packaged builds install the locked Composer dependencies into this directory and point the worker at the bundled PHP runtime.

Fresh runs dogfood the SDK's first-class Agent/Runner API: run-invariant settings (provider, model, tools, permissions, HITL) are mapped onto an `Agent`, per-run inputs (`onThinking`, `images`, `cwd`, `maxBudgetUsd`, `ephemeral: false`) onto `RunOptions`, and the run executes via `Runner::stream($agent, $prompt, $runOptions)`. Two request behaviors have no Agent/RunOptions counterpart and keep the legacy `HaoCode` facade: session continuation (`haocodeSessionId`, which the facade redirects to a resumed `Conversation`) and extra provider `headers` (e.g. GitHub Copilot); `resume_interrupt` also stays on `HaoCode::streamResumeInterrupt` because Runner has no interrupt-resume API. All paths emit the identical `Message` stream, so the JSON-lines contract is unchanged.

An optional structured `agent` request field (`{ name, prompt?, model?: { providerID, modelID } }`) binds an OpenCode agent definition to the SDK `Agent`: `name` becomes the Agent name (default `haowork`), `prompt` fills the `appendSystemPrompt` slot (appended to the default coding system prompt — deliberately not `systemPrompt`, which would replace the default), and `model.modelID` overrides the provider section's model id. A structured `agent.prompt` takes precedence over the legacy top-level `appendSystemPrompt` field.

A resumed session keeps the working directory its transcript was recorded under, and the SDK refuses a config `cwd` that differs from it. The optional `allowCwdOverride: true` request field is forwarded to `HaoCodeConfig` when the vendored SDK has that flag, so a session the user moved to another project runs its tools there.

Long-running tasks have no practical turn limit by default (`PHP_INT_MAX`). A positive `maxTurns` value in a worker request takes precedence; otherwise `HAOWORK_HAOCODE_MAX_TURNS` can impose a process-wide finite limit. Invalid and non-positive values fall back to the next valid level. Users can still stop an active run through Hao Work's abort control.

An explicit empty `allowedTools` list means the run has no tools at all. The SDK registers `AskUserQuestion` outside `allowedTools`, so the worker switches that tool off as well when the normalized list is empty. A request that omits `allowedTools` keeps the default tool list and keeps asking.

## HITL modes

The worker accepts optional `hitlMode` / `hitlReviewModel` request fields and forwards them to the SDK's `HaoCodeConfig`. Missing or invalid `hitlMode` values fall back to `ask`. All classification, guardian review, and batch settlement are enforced **inside the HaoCode SDK** (`HaoCode\Services\Hitl`, since v1.12.0); the worker only passes configuration and translates stream events.

- `ask` (default): every configured tool interrupt is emitted for human approval.
- `smart`: the SDK classifies each interrupt batch by deterministic rule (`HitlPolicy`), sends gray-zone actions to a guardian review (`HitlReviewer`, a tool-less `HaoCode::structured()` call with a 30-second budget, using `hitlReviewModel` or the run's model), and auto-settles batches it can; anything red-lined, malformed, unsure, or circuit-broken escalates to a human with a per-action reason. Automatically settled actions never produce an interrupt.
- `auto`: tool interrupts are auto-approved; `AskUserQuestion` still interrupts, except in a run with an empty tool list.

Each decided action produces one event line on the stream (emitted by the SDK, forwarded verbatim):

```
{"type":"auto_decision","sessionId":"...","interruptId":"...","actionId":"...","toolName":"...","toolInput":{...},"decision":"approve|reject|escalate","source":"rule|review|batch","riskLevel":"low|medium|high|critical","reason":"..."}
```

`escalate` events precede an interrupt that needs a human; their `reason` carries a machine-readable prefix family (`rule:red_line:…`, `rule:ask:…`, `review:unavailable:…`, `review:unsure`, `batch:escalated`, `batch:circuit_breaker`).

## Tests

- `node --test worker.test.mjs` — worker protocol tests against a fake autoloader.
- SDK-side policy, reviewer, and decider tests live in the hao-code repository (`tests/Unit/Hitl/`, `tests/Feature/SmartHitlModeTest.php`).

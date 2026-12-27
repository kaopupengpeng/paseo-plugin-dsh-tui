# DSH (dsh-tui) provider

Runs DeepSeek Harness's ACP profile (`dsh --profile acp`) as a Paseo provider, so an
agent you start in Paseo is a DSH session. It adds the two things DSH's ACP surface
does not expose: permission modes in the agent header, and slash commands in the
composer. The plugin has no screens of its own; the conversation stays in Paseo's
normal agent view.

Paseo talks ACP to the `dsh` executable. The plugin owns that child process: it starts
`dsh acp`, publishes three permission modes into the session so Paseo can render mode
buttons, answers mode switches itself, and advertises and answers the slash commands.
`dsh` still runs the session, the tools, the model calls and its own persistence.

Setup needs a separately installed `dsh` (0.2.x) on the daemon's `PATH`, or `DSH_BIN`
pointing at it, plus Paseo 0.20.0 or later. The plugin never downloads, installs or
updates DSH, and it never edits DSH's configuration. Models, reasoning effort and skills
are whatever the `acp` profile in your DSH installation composes; configure them there.
The model catalog is refreshed in the background because the profile can change without
the `dsh` binary changing.
Setting `DSH_PERMISSION_MODE` on the daemon chooses the default mode for new agents.

Inline images work too: ACP advertises image prompts once, at `initialize`, from the route
the `acp` row composes, and Paseo only shows attachments when that answer says yes. The
transport reads the composed profile (`dsh --profile acp --dump-config`) and, when the
route cannot carry images, retries `initialize` in a child started with a temporary
`--patch` overlay that points the `acp` row at this plugin's
`DSH_ACP_PROVIDER`/`DSH_ACP_MODEL` override or the profile's own `agent-default-model`.
The overlay is kept only after the retry confirms image support, and `/status` reports the
route; a failed candidate is retried after a ten-minute cooldown. The composed profile is
read fresh for each verification, so a later change to `agent-default-model` or its
provider takes effect on the next connection without reloading the plugin. If
`agent-default-model` is missing from an explicit `llm-pi-ai` model list (in the
`providers` dict or a standalone provider row), the plugin checks the provider's model
catalog using DSH's listing endpoints; a model that still exists and declares image input
is added back through the temporary overlay, while a stale or text-only model falls back to
an image-capable model already in the profile. A provider's `defaultInput` counts as image
support when a model omits `input`. Providers that inherit DSH's installed catalog (no
explicit `models` list) are never rewritten into a one-model list.

The three modes are Read only (reads inside the workspace; writes and shell side
effects are sandboxed out), Workspace write (reads and writes inside the session
workspace with approvals for escalation) and Full access (no filesystem sandbox and no
approval prompts). The composer accepts `/permission`, `/effort`, `/model`, `/status`,
`/cost`, `/compact`, `/clear` and `/help`. Model and reasoning effort also appear in
Paseo's normal selectors, because they are DSH's own configuration options.

Data and permissions: the plugin sends no telemetry and stores no prompt or session data
beyond a small session-id alias map under
`~/.paseo/plugin-data/paseo-dsh-tui/session-aliases.json`. Prompt text, images and tool results travel through the
`dsh` process to the model route configured in that DSH installation. The spawned `dsh`
process inherits the daemon's environment, which is how it reaches its own credentials;
the plugin itself reads no credentials except, when `agent-default-model` is missing from
an explicit model list, the provider's `apiKeyEnv` from the daemon environment or
`$DSH_HOME/.env` / the daemon working directory's `.env` to authenticate one
protocol-specific catalog check; the key is never logged or persisted.
It starts one `dsh` process per agent session,
restarts that process when the permission mode changes after open but before the first
user turn, and —
only when the profile's ACP route cannot carry images — once more to verify an
image-capable route (a failed verification is retried after a ten-minute cooldown). That
verification leaves one small `--patch` file (mode 0600) in a temporary
directory, removed when the plugin unloads; DSH's own configuration is never modified. It
runs `dsh --version` and `dsh --profile acp --dump-config` when it needs provider status or
the ACP route. Session logs remain in DSH's own storage.

Limitations: a permission mode cannot change once the session has a user turn, because
DSH records the policy in the session log; the plugin reports that instead of applying
it. DSH implements `session/resume` rather than `session/load`; the transport advertises
`loadSession` and maps Paseo's `session/load` onto DSH `session/resume`. DSH does not
replay the old transcript on resume; Paseo keeps its own persisted timeline. A
permission-mode rebuild before the first turn keeps an old→new session-id alias under
`~/.paseo/plugin-data/paseo-dsh-tui/session-aliases.json`. `/compact`, `/plan`, `/goal` and
`/feedback` have no ACP transport. Reasoning-effort values follow the selected model.
Image input follows the ACP route and the live model: after switching to a model without
image input, image prompts are refused with an explanation in chat. Without an
image-capable route in the profile, and with no missing `agent-default-model` that the
provider catalog confirms as image-capable, the provider stays text-only.

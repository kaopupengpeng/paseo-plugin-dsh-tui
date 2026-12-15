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
updates DSH, and it does not read or write DSH's configuration. Models, reasoning
effort and skills are whatever the `acp` profile in your DSH installation composes;
configure them there. Setting `DSH_PERMISSION_MODE` on the daemon chooses the default
mode for new agents.

The three modes are Read only (reads inside the workspace; writes and shell side
effects are sandboxed out), Workspace write (reads and writes inside the session
workspace with approvals for escalation) and Full access (no filesystem sandbox and no
approval prompts). The composer accepts `/permission`, `/effort`, `/model`, `/status`,
`/cost`, `/compact`, `/clear` and `/help`. Model and reasoning effort also appear in
Paseo's normal selectors, because they are DSH's own configuration options.

Data and permissions: the plugin makes no network requests, sends no telemetry and
stores nothing. Prompt text and tool results travel through the `dsh` process to the
model route configured in that DSH installation. The spawned `dsh` process inherits
the daemon's environment, which is how it reaches its own credentials; the plugin
itself reads no credentials. It starts one `dsh` process per agent session, restarts
that process only when a permission mode is chosen before the first user turn, and
runs `dsh --version` when Paseo asks for provider status. Session logs remain in DSH's
own storage.

Limitations: a permission mode cannot change once the session has a user turn, because
DSH records the policy in the session log; the plugin reports that instead of applying
it. DSH does not offer `session/load`, so Paseo shows `Persistence: false` and an agent
does not reopen after a daemon or plugin restart. `/compact`, `/plan`, `/goal` and
`/feedback` have no ACP transport. Reasoning-effort values follow the selected model.

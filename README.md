# paseo-plugin-dsh-tui

[Paseo](https://paseo.sh) provider for **DeepSeek Harness** (`dsh acp`): the DSH agent
shows up in Paseo's Providers list, with dsh-tui style permission modes and slash
commands in the composer.

Paseo already runs any ACP CLI through `agents.providers.<id>.extends: "acp"`. This
plugin exists for the parts plain ACP mode cannot express:

1. **Permission modes.** `DSH_PERMISSION_MODE` is read once when DSH composes its
   profile, and DSH records the resulting sandbox/approval policy in the session log.
   The plugin owns the `dsh acp` child process, so a mode chosen before the agent's
   first turn is applied by re-creating the native session inside a child spawned with
   the new policy (the client-facing session id stays stable; frames are translated).
2. **Modes in the ACP surface.** `dsh-acp` advertises no `modes` and implements no
   `session/set_mode`. The transport injects a `modes` block into the `session/new`
   result, so Paseo renders mode buttons and routes switches to `session/set_mode`,
   which the transport answers itself.
3. **Slash commands.** `dsh-acp` never sends `available_commands_update` and passes
   `/text` to the model verbatim. The transport advertises this provider's command
   inventory after `session/new` and intercepts the matching prompts, answering them
   with real ACP config writes or an explanation.

## Install

```sh
# straight from GitHub
paseo plugin install git:kaopupengpeng/paseo-plugin-dsh-tui

# or from npm (after the publish workflow ran)
paseo plugin install npm:paseo-plugin-dsh-tui

# or from a local checkout (development)
paseo plugin install /path/to/paseo-plugin-dsh-tui
```

Then:

```sh
paseo plugin ls                       # paseo-dsh-tui: running
paseo provider ls                     # dsh-tui: Read only, Workspace write, Full access
paseo provider diagnostic dsh-tui     # dsh version, model count, ready
```

Requirements: Paseo >= 0.20.0 and `dsh` on `PATH` (`dsh --version` should print
0.2.x). Override the binary with `DSH_BIN`.

## Use

In Paseo, create an agent with provider **DSH (dsh-tui)** and pick a mode:

| Mode | What the agent gets |
| --- | --- |
| Read only | reads inside the workspace; writes and shell side effects are sandboxed out |
| Workspace write | reads and writes inside the session workspace, approvals for escalation |
| Full access | no filesystem sandbox and no approval prompts |

The mode is chosen when the agent is created (or before its first turn). Once the
session has a user turn, DSH's logged policy wins over a resumed session's
environment, so a later switch is refused with an explanation instead of silently
doing nothing.

Model and reasoning effort use Paseo's normal selectors. Effort is DSH's
`reasoning_effort` config option (off / low / high / max here), so it appears as a
thinking selector; `/effort` is the same control from the keyboard.

CLI equivalents:

```sh
paseo run --provider dsh-tui --mode read-only --title "triage" "..."
paseo send <agent> "/permission status"
```

## Commands

| Command | What happens |
| --- | --- |
| `/permission <mode>\|status` | re-creates the session in a child with that sandbox policy (only before the first turn) |
| `/effort <id>\|status` | `session/set_config_option` on `reasoning_effort` |
| `/model <provider/model>\|status` | `session/set_config_option` on `model`, matched against the advertised catalog |
| `/status` | session id, cwd, mode, model, effort, token usage |
| `/cost` | token usage (DSH does not report price over ACP) |
| `/compact`, `/clear` | explain why ACP has no transport for them |
| `/help` | the list above |

Unknown `/name` text is forwarded to the agent unchanged, matching dsh-tui's
fallthrough.

## Configuration

Optional overrides in `~/.paseo/config.json`, keyed by the provider id `dsh-tui`. The
ids below come from one deployment's DSH profile; use whatever your `dsh` reports
(`paseo provider models dsh-tui`):

```json
"agents": { "providers": { "dsh-tui": {
  "enabled": true,
  "models": [{ "id": "[\"magpie\",\"volcengine-plan/deepseek-v4-1-flash-261017\"]",
              "label": "DeepSeek V4.1 Flash (Agent Plan)", "isDefault": true,
              "thinkingOptions": [{ "id": "off", "label": "Off" }, { "id": "low", "label": "Low" },
                                  { "id": "high", "label": "High" }, { "id": "max", "label": "Max" }] }],
  "shownModels": ["[\"magpie\",\"volcengine-plan/deepseek-v4-1-flash-261017\"]"]
} } }
```

Environment:

| Variable | Effect |
| --- | --- |
| `DSH_BIN` | executable to run (default `dsh`) |
| `DSH_ACP_DEFAULT_MODEL` | default model id; otherwise the provider prefers the model family that owns most of the catalog |
| `DSH_PERMISSION_MODE` (on the daemon) | default mode for new agents (default `workspace-write`) |

## How it works

| File | Role |
| --- | --- |
| `index.server.ts` | plugin entry: registers the provider |
| `server/provider.ts` | registration (`runAcpProvider` + connector), status/installation probes, default-model discovery transformer |
| `server/transport.ts` | `dsh acp` process supervision, ACP framing, mode rebinding, command interception, config-option sanitising |
| `server/permission.ts` | the three permission modes and their `DSH_PERMISSION_MODE` values |
| `server/commands.ts` | command inventory, parsing and handlers |

Paseo compiles the TypeScript with esbuild when the plugin loads, so the published
package ships sources only; the plugin SDK is provided by the host.

## Compared with existing DSH providers

Two community plugins already bring DSH to Paseo; this one is deliberately narrower and
adds the two things they leave out:

| | this plugin | [paseo-deepseek-harness](https://github.com/geoqiao/paseo-stuff/tree/main/plugins/deepseek-harness) | [paseo-dsh](https://github.com/liuxing7954/paseo-dsh) |
| --- | --- | --- | --- |
| transport | ACP (`dsh --profile acp`) | ACP (`dsh --profile acp`) | native provider |
| permission modes in the UI | yes (read-only / workspace-write / full access) | no | yes (presets) |
| composer slash commands | yes (`/permission`, `/effort`, `/model`, `/status`, `/cost`, `/compact`, `/clear`, `/help`) | no | yes (slash menu) |
| history replay after reload | no (Paseo shows `Persistence: false`) | yes (reads DSH's session log) | yes |
| usage / balance panel | token usage only | balance panel | yes |

If you want replay, images, plan mode or steering, use one of those. If the dsh-tui
workflow is what you are after — choosing the sandbox per agent and driving it from the
composer — this plugin is the small, single-purpose option.

## Data and permissions

- The plugin makes no network requests, sends no telemetry and stores nothing.
- Prompt text and tool results travel through the `dsh` process to the model route
  configured in that DSH installation.
- The spawned `dsh` process inherits the daemon's environment, which is how it reaches
  its own credentials; the plugin reads no credentials itself.
- It starts one `dsh` process per agent session, restarts that process only when a
  permission mode is chosen before the first user turn, and runs `dsh --version` when
  Paseo asks for provider status.
- It writes no files. Session logs stay in DSH's own storage.

## Known limits

- Permission mode cannot change a session that already has a user turn: DSH's
  recorded policy wins over a resumed session's environment.
- `session/load` is not advertised, so Paseo reports `Persistence: false`; a daemon
  or plugin restart ends the agent's runtime rather than reopening it.
- `/compact`, `/plan`, `/goal`, `/feedback` have no ACP transport.
- `/effort` values follow the selected model (e.g. some routes only expose
  provider-default / low / high).

## Development

```sh
npm ci --include=dev
npm run typecheck
paseo plugin install "$PWD"
paseo plugin reload paseo-dsh-tui
paseo plugin logs paseo-dsh-tui
```

## License

MIT

# paseo-plugin-dsh-tui

[Paseo](https://paseo.sh) provider for **DeepSeek Harness** (`dsh acp`): the DSH agent
shows up in Paseo's Providers list, with dsh-tui style permission modes, slash commands
and inline image input in the composer.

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
4. **Inline images.** `dsh-acp` settles `promptCapabilities.image` once, at `initialize`,
   from the route its `acp` row composes. Paseo only offers attachments when that answer
   says yes, and DSH refuses image blocks it never advertised — so the shipped
   `deepseek-official/deepseek-v4-flash` pin made the whole provider look text-only. The
   transport checks the child's `initialize` and re-initializes once against a route that
   declares image input, keeping it only after the retry confirms it. See [Images](#images).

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
0.2.x or newer). Override the binary with `DSH_BIN`.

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

The model list is discovered from the `acp` profile and refreshed in Paseo's background
catalog refresh, so model changes made in DSH (for example by a gateway plugin updating
model ids) show up without relying on an on-disk catalog cache.

CLI equivalents:

```sh
paseo run --provider dsh-tui --mode read-only --title "triage" "..."
paseo run --provider dsh-tui --image screenshot.png "这张截图里的报错是什么？"
paseo send <agent> "/permission status"
```

## Images

Attach or paste an image in the composer and DSH receives it as an ACP image block: it
stores the pixels in its own attachment store and sends them to the model together with
the prompt. Two things have to line up:

1. The connection advertises `promptCapabilities.image`. Paseo derives its `prompt.image`
   capability from that single `initialize` answer, so without it the composer has no
   attachment path at all.
2. The session's model declares image input. DSH checks the live model again for every
   prompt, not only at `initialize`.

`dsh-acp` computes the advertisement from the provider/model the `acp` row composes, and
its shipped pin is `deepseek-official/deepseek-v4-flash`, which declares no image input
even on installations whose model selector offers image models. Before answering
Paseo's `initialize`, the transport reads the composed profile
(`dsh --profile acp --dump-config`) and, when the child reports no image support, retries
the same request in a child started with a `--patch` overlay that points the `acp` row at:

- `DSH_ACP_PROVIDER` + `DSH_ACP_MODEL`, when both are set on the daemon; otherwise
- the profile's own `agent-default-model`.

If `agent-default-model` names a provider/model pair that is missing from an explicit
`llm-pi-ai` `models` list (whether the provider lives in `llm-pi-ai.config.providers` or
in a standalone `@deepseek-ai/dsh-llm-pi-ai/provider` row), the transport asks that
provider's model catalog whether the model still exists and declares image input, using
the same listing endpoints and auth headers as DSH's own pi-ai discovery. When it does,
the temporary overlay adds the model back to the provider's `models` list (using the
catalog's context window, output limit, and reasoning levels) and uses it. A provider's
`defaultInput` also counts as image support when a model entry omits `input`. When the
named model is stale or text-only, the overlay falls back to an image-capable model
already declared by the profile, so a renamed gateway model does not leave the provider
permanently text-only. Providers that inherit DSH's installed pi-ai catalog (no explicit
`models` list) are left alone, because writing a one-model list would replace the whole
catalog. The `/status` images row names the source (`agent-default-model`,
`agent-default-model-catalog`, or `profile-fallback`).

The overlay route is kept only when the retried `initialize` really reports image support;
otherwise the profile's route is restored, so a route that cannot help never silently
becomes the default model. Once a route is proven, later agents start directly on it; a
candidate that failed is skipped for ten minutes and then retried, so a gateway that was
down during the first `initialize` does not keep the provider text-only for the rest of
the process. The composed profile is read again for every verification instead of being
cached for the plugin's lifetime, so changing `agent-default-model` (or the provider that
owns its model) is picked up on the next connection without reloading the plugin.
`/status` reports the route in use and, when images stay off, the candidate that was tried.

If Paseo's model selector is then switched to a text-only model, DSH refuses the image at
prompt time. The provider answers that in chat, naming the model and pointing at `/model`
and a fresh agent, instead of failing the turn with a raw JSON-RPC error; any other prompt
error is still reported as an error.

When the profile offers no image-capable route and no override is set, the provider stays
text-only: the composer keeps its normal text-only surface and `/status` says why.

## Commands

| Command | What happens |
| --- | --- |
| `/permission <mode>\|status` | re-creates the session in a child with that sandbox policy (only before the first turn) |
| `/effort <id>\|status` | `session/set_config_option` on `reasoning_effort` |
| `/model <provider/model>\|status` | `session/set_config_option` on `model`, matched against the advertised catalog |
| `/status` | session id, cwd, mode, model, effort, image route, token usage |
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
| `DSH_ACP_PROVIDER` + `DSH_ACP_MODEL` | this plugin's own override for the ACP route it verifies for images (both must be set); it never edits the profile |
| `DSH_PERMISSION_MODE` (on the daemon) | default mode for new agents (default `workspace-write`) |

## How it works

| File | Role |
| --- | --- |
| `index.server.ts` | plugin entry: registers the provider |
| `server/provider.ts` | registration (`runAcpProvider` + connector), per-session mode hint and persistence events, status/installation probes, default-model discovery transformer |
| `server/transport.ts` | `dsh acp` process supervision, ACP framing, `session/load`→`session/resume` bridge, mode rebinding, command interception, config-option sanitising |
| `server/image-route.ts` | composed-profile route discovery, provider-catalog self-healing, the temporary `--patch` overlay, and the verified-route memory |
| `server/session-aliases.ts` | persistent wire→native session id aliases for permission-mode rebuilds |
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
| inline images | yes, when some route in the profile declares image input (verified at `initialize`) | — | — |
| history replay after reload | yes (Paseo `session/load` maps to DSH `session/resume`; DSH does not replay the transcript) | yes (reads DSH's session log) | yes |
| usage / balance panel | token usage only | balance panel | yes |

If you want replay, plan mode or steering, use one of those. If the dsh-tui
workflow is what you are after — choosing the sandbox per agent and driving it from the
composer — this plugin is the small, single-purpose option.

## Data and permissions

- The plugin sends no telemetry. It stores only a small session-id alias map
  (`~/.paseo/plugin-data/paseo-dsh-tui/session-aliases.json`) so a permission-mode rebind
  can still be resumed under the id Paseo knows.
- The plugin normally makes no network requests. Only when `agent-default-model` is
  missing from an explicit provider model list does it request that provider's model
  catalog (using DSH's protocol-specific listing endpoint) to check whether the model still
  exists and supports images.
- Prompt text and tool results travel through the `dsh` process to the model route
  configured in that DSH installation.
- The spawned `dsh` process inherits the daemon's environment, which is how it reaches
  its own credentials. For the optional catalog check above, the plugin reads the
  provider's `apiKeyEnv` from the daemon environment or `$DSH_HOME/.env` / the daemon
  working directory's `.env` to authenticate that request; the key is never logged or
  persisted.
  The temporary overlay is written with mode 0600 and removed when the plugin unloads.
- It starts one `dsh` process per agent session, restarts that process only when the
  permission mode changes after the session opened but before the first user turn, or
  once to verify an image-capable route, and runs `dsh --version` when Paseo asks for
  provider status.
- It never edits DSH's configuration. It reads the composed `acp` profile with
  `dsh --profile acp --dump-config`, and when the ACP route cannot carry images it writes
  one small `--patch` overlay into a temporary directory (`$TMPDIR/paseo-dsh-tui-*`) and
  passes that path to the child; the directory is removed when the plugin unloads. Session
  logs stay in DSH's own storage.

## Known limits

- Permission mode cannot change a session that already has a user turn: DSH's
  recorded policy wins over a resumed session's environment.
- DSH implements `session/resume`, not `session/load`; the transport advertises
  `loadSession` and maps Paseo's `session/load` onto DSH `session/resume`. DSH does not
  replay the old transcript on resume; Paseo keeps its own persisted timeline. Changing
  the permission mode before the first turn re-creates the native DSH session, and the
  old→new session id alias is kept in the map above.
- `/compact`, `/plan`, `/goal`, `/feedback` have no ACP transport.
- `/effort` values follow the selected model (e.g. some routes only expose
  provider-default / low / high).
- Image input belongs to the ACP route and the live model, not to the session: after
  `/model` (or Paseo's model selector) picks a model without image input, image prompts are
  refused with an explanation in chat.

## Development

```sh
npm ci --include=dev
npm run typecheck
paseo plugin install "$PWD"
paseo plugin reload paseo-dsh-tui
paseo plugin logs paseo-dsh-tui
```

To check image routing end to end against your DSH installation:

```sh
paseo run --provider dsh-tui --image /path/to/screenshot.png "这张图里的数字是什么？"
paseo send <agent> "/status"        # the images row names the ACP route in use
```

`DSH_ACP_PROVIDER`/`DSH_ACP_MODEL` override the route the transport verifies; without them
the profile's `agent-default-model` is tried. If that model is missing from an explicit
provider model list, the plugin checks the provider's model catalog (using DSH's listing
endpoint) and falls back to an image-capable model already declared by the profile when
the named model is stale. Providers that inherit DSH's installed catalog are left alone.

## License

MIT

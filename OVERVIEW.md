# DSH (dsh-tui) provider

Runs DeepSeek Harness (`dsh acp`) as a Paseo agent provider. It speaks ACP over
`dsh --profile acp` and adds the parts of the dsh-tui experience that ACP does not
carry itself.

Permission modes appear as Paseo mode buttons: `Read only`, `Workspace write`,
`Full access`. DSH bakes its sandbox and approval policy into the profile through
`DSH_PERMISSION_MODE` and records it in the session log, so a mode chosen while the
agent is being created is applied by re-creating the native session inside a child
spawned with that policy. A session that already has a user turn keeps the policy it
was recorded with; switching then is refused with an explanation instead of silently
doing nothing.

Slash commands appear in the composer: `/permission`, `/effort`, `/model`, `/status`,
`/cost`, `/compact`, `/clear`, `/help`. DSH treats ACP prompt text as model input, so
this provider advertises and answers these commands itself. `/effort` and `/model`
write through to `session/set_config_option`, `/permission` performs the mode switch,
and commands with no ACP transport (`/compact`, `/clear`) explain that instead of
pretending.

Reasoning effort is the same `reasoning_effort` config option DSH already advertises,
so Paseo renders it as a thinking selector next to the model.

Requirements: Paseo >= 0.20.0 and `dsh` on `PATH` (override with `DSH_BIN`). New
sessions run the shipped `acp` profile; its model routes and skills are whatever
`~/.dsh/profiles/acp` composes. The provider's default model follows the profile
family with the most models unless `DSH_ACP_DEFAULT_MODEL` or a `models` override in
`config.json` names one.

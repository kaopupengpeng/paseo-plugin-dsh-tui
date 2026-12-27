/**
 * The `/` commands this provider owns in the Paseo input box.
 *
 * DeepSeek Harness hands ACP prompt text to the model verbatim: `dsh-acp` mounts no
 * command surface and never sends `available_commands_update`, so `/compact` typed into
 * Paseo would otherwise become a model message. This provider therefore advertises its
 * own command inventory and answers those prompts itself, mapping each command onto the
 * ACP surface that really exists (`session/set_config_option`), onto the transport-level
 * permission swap, or onto an honest explanation when DSH exposes no remote control.
 */

export interface AcpSelectOption {
  value: string;
  name: string;
  group?: string;
  description?: string;
}

export interface AcpConfigOption {
  id: string;
  name?: string;
  category?: string;
  currentValue?: string;
  options?: Array<AcpSelectOption | { group: string; name: string; options: AcpSelectOption[] }>;
}

export interface CommandContext {
  permissionModeId(): string;
  switchPermission(value: string): Promise<void>;
  configOptions(): readonly AcpConfigOption[];
  setConfigOption(configId: string, value: string): Promise<void>;
  imageSupport(): {
    advertised: boolean | null;
    route: string | null;
    source: string | null;
    attempted: string | null;
  };
  sessionInfo(): { sessionId: string | null; cwd: string | null; usage: { used: number; size: number } };
}

export interface CommandDefinition {
  name: string;
  description: string;
  argumentHint?: string;
  run(args: string, context: CommandContext): Promise<string>;
}

const MAX_LISTED_MODELS = 20;

function selectOption(configOptions: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return configOptions.find((option) => option.category === "model" && option.id === "model") ??
    configOptions.find((option) => option.category === "model");
}

function thinkingOption(configOptions: readonly AcpConfigOption[]): AcpConfigOption | undefined {
  return configOptions.find((option) => option.category === "thought_level");
}

function flatOptions(option: AcpConfigOption | undefined): AcpSelectOption[] {
  if (!option?.options) {
    return [];
  }
  return option.options.flatMap((candidate) =>
    "options" in candidate && Array.isArray(candidate.options)
      ? candidate.options.map((nested: AcpSelectOption) => ({ ...nested, group: (candidate as { group: string }).group }))
      : [candidate as AcpSelectOption],
  );
}

function currentModel(option: AcpConfigOption | undefined): string {
  if (!option) {
    return "unknown";
  }
  const match = flatOptions(option).find((candidate) => candidate.value === option.currentValue);
  return match?.name ?? String(option.currentValue ?? "unknown");
}

/** Human-readable label of the selected model, for `/status` and error notices. */
export function currentModelLabel(configOptions: readonly AcpConfigOption[]): string {
  return currentModel(selectOption(configOptions));
}

function usageLine(usage: { used: number; size: number }): string {
  if (!usage.size) {
    return "context usage: not reported yet";
  }
  const percent = ((usage.used / usage.size) * 100).toFixed(1);
  return `context: ${usage.used.toLocaleString()} / ${usage.size.toLocaleString()} tokens (${percent}%)`;
}

function sourceLabel(source: string | null): string {
  switch (source) {
    case "env":
      return "env override";
    case "env-catalog":
      return "env override（已从 provider 目录补回 profile 模型列表）";
    case "agent-default-model":
      return "agent-default-model";
    case "agent-default-model-catalog":
      return "agent-default-model（已从 provider 目录补回 profile 模型列表）";
    case "profile-fallback":
      return "profile-fallback（agent-default-model 不可用，已改用 profile 中的可用图片模型）";
    default:
      return source ?? "";
  }
}

function imageLine(image: {
  advertised: boolean | null;
  route: string | null;
  source: string | null;
  attempted: string | null;
}): string {
  if (image.advertised === true) {
    if (image.route === null) {
      return "on — profile 的 ACP 路由本身声明了 image；会话所选 model 仍需声明 image 输入";
    }
    const source = image.source === null ? "" : `（overlay: ${sourceLabel(image.source)}）`;
    return `on — ACP 路由 \`${image.route}\`${source}；会话所选 model 仍需声明 image 输入`;
  }
  if (image.advertised === false) {
    const tried = image.attempted === null ? "" : `，\`${image.attempted}\` 也试过`;
    return `off — profile 的 ACP 路由没有声明 image${tried}；用 DSH_ACP_PROVIDER + DSH_ACP_MODEL 指定支持图片的路由，或让 profile 的 agent-default-model 指向模型列表里声明 image 的模型`;
  }
  return "unknown — 尚未 initialize";
}

async function setModel(args: string, context: CommandContext): Promise<string> {
  const option = selectOption(context.configOptions());
  if (!option) {
    return "这个会话没有 model 配置项。";
  }
  const candidates = flatOptions(option);
  const wanted = args.trim();
  if (!wanted) {
    return [
      `当前 model: **${currentModel(option)}**`,
      "",
      ...candidates
        .slice(0, MAX_LISTED_MODELS)
        .map((candidate) => `- \`${candidate.group ? `${candidate.group}/` : ""}${candidate.name}\``),
      candidates.length > MAX_LISTED_MODELS ? `…共 ${candidates.length} 个` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }
  const exact = candidates.find((candidate) => candidate.value === wanted);
  const byPath = candidates.find(
    (candidate) =>
      (candidate.group ? `${candidate.group}/${candidate.name}` : candidate.name).toLowerCase() === wanted.toLowerCase(),
  );
  const byName = candidates.filter((candidate) => candidate.name.toLowerCase().includes(wanted.toLowerCase()));
  const byValue = candidates.find((candidate) => candidate.value.toLowerCase().includes(wanted.toLowerCase()));
  const chosen = exact ?? byPath ?? (byName.length === 1 ? byName[0] : undefined) ?? byValue;
  if (!chosen) {
    const ambiguous = byName.length > 1 ? `匹配到多个: ${byName.slice(0, 10).map((item) => item.name).join(", ")}` : "没有匹配的 model";
    return `${ambiguous}。用 /model 查看候选。`;
  }
  await context.setConfigOption(option.id, chosen.value);
  return `model 已切换为 **${chosen.name}**`;
}

async function setEffort(args: string, context: CommandContext): Promise<string> {
  const option = thinkingOption(context.configOptions());
  if (!option) {
    return "这个 model 没有可调的 reasoning effort。";
  }
  const candidates = flatOptions(option);
  const wanted = args.trim().toLowerCase();
  const current = candidates.find((candidate) => candidate.value === option.currentValue);
  if (!wanted) {
    return [
      `当前 effort: **${current?.name ?? option.currentValue ?? "unknown"}**`,
      `可选: ${candidates.map((candidate) => `\`${candidate.value}\``).join(" ")}`,
    ].join("\n");
  }
  const chosen = candidates.find((candidate) => candidate.value.toLowerCase() === wanted) ??
    candidates.find((candidate) => candidate.name.toLowerCase() === wanted);
  if (!chosen) {
    return `effort \`${wanted}\` 不在这颗 model 的可选值里: ${candidates.map((candidate) => candidate.value).join(", ")}`;
  }
  await context.setConfigOption(option.id, chosen.value);
  return `reasoning effort 已切换为 **${chosen.name}**（下一步生效）`;
}

async function permission(args: string, context: CommandContext): Promise<string> {
  const wanted = args.trim();
  if (!wanted || wanted.toLowerCase() === "status") {
    return [
      `当前 permission: **${context.permissionModeId()}**`,
      "切换方式：`/permission read-only|workspace-write|danger-full-access`，或点 Paseo 的模式按钮。",
      "注意：DSH 的 sandbox/approval 只能由 `DSH_PERMISSION_MODE` 在启动时决定，所以切换会重启 `dsh acp` 进程并用 `session/resume` 接回同一会话（当前轮结束后才允许）。",
    ].join("\n");
  }
  await context.switchPermission(wanted);
  return `permission 已切换为 **${context.permissionModeId()}**（进程已按新的 sandbox 策略重启，会话历史保留）`;
}

function status(context: CommandContext): string {
  const info = context.sessionInfo();
  const configOptions = context.configOptions();
  const model = selectOption(configOptions);
  const effort = thinkingOption(configOptions);
  const currentEffort = flatOptions(effort).find((candidate) => candidate.value === effort?.currentValue);
  return [
    "| 项 | 值 |",
    "|---|---|",
    `| provider | dsh-tui (\`dsh acp\`) |`,
    `| permission | \`${context.permissionModeId()}\` |`,
    `| model | \`${currentModel(model)}\` |`,
    `| effort | \`${currentEffort?.value ?? effort?.currentValue ?? "n/a"}\` |`,
    `| images | ${imageLine(context.imageSupport())} |`,
    `| session | \`${info.sessionId ?? "未建立"}\` |`,
    `| cwd | \`${info.cwd ?? "unknown"}\` |`,
    `| ${usageLine(info.usage)} | |`,
  ].join("\n");
}

function compact(): string {
  return [
    "**`/compact` 在 ACP 上没有通道。** DSH 的 compaction 是引擎内部 seam（`dsh-command-compact` 只在 TUI/Web 的命令面注册；`dsh-acp` 既没有 `compact` 方法也没有 command 通知），所以这个入口无法真正触发压缩。",
    "",
    "可以这样替代：",
    "- 让上下文按阈值自动压缩（本 profile 的 `compaction-basic` 在 ~60% 时触发）；",
    "- 或直接说「先把当前进展写进 NOTES.md 再继续」，用文件承载跨轮状态。",
  ].join("\n");
}

function clear(): string {
  return "`/clear` 是 dsh-tui 的清屏动作（只清视图，不动会话日志）。Paseo 里对应的是新建 agent 或切到别的会话；本会话历史不受影响。";
}

function help(commands: readonly CommandDefinition[]): string {
  const lines = [
    "**本 provider 自带的 slash 命令**（由 Paseo 插件实现，不是 DSH 原生命令）：",
    "",
    ...commands.map((command) =>
      `- \`/${command.name}${command.argumentHint ? ` ${command.argumentHint}` : ""}\` — ${command.description}`,
    ),
    "",
    "DSH 的 ACP 面不支持 `/plan`、`/goal`、`/feedback`，也不解析 `/` 文本（会当普通消息发给模型）；effort 与 permission 通过 ACP 配置项和模式按钮调节。",
  ];
  return lines.join("\n");
}

export const COMMANDS: readonly CommandDefinition[] = [
  {
    name: "permission",
    description: "查看或切换沙箱/审批策略（会重启 dsh acp 并 resume 同一会话）",
    argumentHint: "read-only|workspace-write|danger-full-access|status",
    run: permission,
  },
  {
    name: "effort",
    description: "查看或切换 reasoning effort（实时生效，下一步开始）",
    argumentHint: "off|low|medium|high|max|status",
    run: setEffort,
  },
  {
    name: "model",
    description: "查看或切换本会话的 model",
    argumentHint: "<provider/model>|status",
    run: async (args, context) => (args.trim() === "status" ? setModel("", context) : setModel(args, context)),
  },
  { name: "status", description: "会话、权限、model、effort 与上下文用量", run: async (_args, context) => status(context) },
  {
    name: "cost",
    description: "上下文 token 用量（DSH 不通过 ACP 报告价格）",
    run: async (_args, context) => usageLine(context.sessionInfo().usage),
  },
  { name: "compact", description: "说明 ACP 没有手动压缩通道", run: async () => compact() },
  { name: "clear", description: "说明清屏是 dsh-tui 侧的视图动作", run: async () => clear() },
  {
    name: "help",
    description: "列出本 provider 支持的 slash 命令",
    run: async (_args) => help(COMMANDS),
  },
];

export function findCommand(name: string): CommandDefinition | undefined {
  const normalized = name.trim().toLowerCase();
  return COMMANDS.find((command) => command.name === normalized);
}

/** Prompt text that Paseo's ACP adapter produces for a `{type:"command"}` prompt: `/name args`. */
export function parseCommandText(text: string): { name: string; args: string } | null {
  const match = /^\/([a-z][a-z0-9-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) {
    return null;
  }
  return { name: match[1].toLowerCase(), args: (match[2] ?? "").trim() };
}

export function commandInventory(): Array<{ name: string; description: string; input?: { hint: string } }> {
  return COMMANDS.map((command) => ({
    name: command.name,
    description: command.description,
    ...(command.argumentHint ? { input: { hint: command.argumentHint } } : {}),
  }));
}

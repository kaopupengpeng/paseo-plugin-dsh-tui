/**
 * Image-capable ACP route for `dsh acp`.
 *
 * `dsh-acp` answers `promptCapabilities.image` once, at `initialize`, from the
 * provider/model pair the active profile composes onto its `acp` row. Three things follow
 * from that:
 *
 *  1. Paseo's ACP adapter grants its `prompt.image` capability only when that initialize
 *     answer says `image: true`; without it the composer has no attachment path at all.
 *  2. DSH rejects image prompt blocks on a connection that never advertised them
 *     (`inline image prompts were not advertised by this connection`).
 *  3. The shipped `dsh-acp-app` patch pins `deepseek-official/deepseek-v4-flash`, whose
 *     route declares no image input, so the provider looks text-only even on an
 *     installation whose model selector offers image models.
 *
 * This module derives one alternative route — this plugin's own `DSH_ACP_PROVIDER` +
 * `DSH_ACP_MODEL` override from the daemon environment, otherwise the profile's own
 * `agent-default-model` — and keeps the `--patch` overlay that re-points the `acp` row at
 * it. The transport verifies the candidate with a second `initialize` and keeps it only
 * when images really become available.
 *
 * A stale `agent-default-model` (for example after a gateway renames a model id) must not
 * leave the provider text-only when the deployment still has image-capable models. Before
 * giving up, the resolver:
 *
 *  - asks the provider's model catalog whether the named model still exists and declares
 *    image input, using the same listing endpoints and headers as DSH's own pi-ai discovery,
 *    and if so adds it back to the profile model list inside the temporary overlay;
 *  - otherwise falls back to an image-capable model already present in the profile.
 *
 * Providers that inherit DSH's installed pi-ai catalog (no explicit `models` list) are left
 * alone: writing a one-model `models` list would replace the entire installed catalog.
 *
 * Nothing here edits DSH's configuration: the overlay is a temporary file under the OS
 * temp directory, passed to the child as `--patch`, and removed when the plugin unloads.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The profile Paseo runs (`dsh acp` is shorthand for `dsh --profile acp`). */
const PROFILE = "acp";
const DUMP_TIMEOUT_MS = 20_000;
const DUMP_MAX_BYTES = 16 * 1024 * 1024;
const CATALOG_TIMEOUT_MS = 3_000;
const CATALOG_MAX_BYTES = 4 * 1024 * 1024;
const FAILURE_COOLDOWN_MS = 10 * 60_000;

export interface AcpRoute {
  provider: string;
  model: string;
}

export type RouteSource =
  | "env"
  | "env-catalog"
  | "agent-default-model"
  | "agent-default-model-catalog"
  | "profile-fallback";

/** A route the transport may hand the child as a `--patch` overlay. */
export interface RouteCandidate extends AcpRoute {
  /** Where the pair came from, shown by `/status`. */
  source: RouteSource;
  /** Overlay file path passed to `dsh acp --patch <path>`. */
  patchPath: string;
}

export interface ProfileModel {
  id: string;
  input: string[];
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoningEfforts?: Record<string, string>;
}

export interface ProfileProvider {
  name: string;
  baseURL?: string;
  apiKeyEnv?: string;
  api?: string;
  /** Route-level fallback for models that omit `input`; defaults to text-only in DSH. */
  defaultInput?: string[];
  /** Provider request headers from the profile, reused for the catalog probe. */
  headers?: Record<string, string>;
  models: ProfileModel[];
  /** True only when the profile writes an explicit `models` list (even an empty one). */
  modelsDeclared: boolean;
  /** Raw top-level row lines when this provider comes from a provider row. */
  rowBlock?: string[];
}

export interface ProfileRoutes {
  /** The route the profile currently composes onto the `acp` row. */
  acp: AcpRoute | null;
  /** The profile's own default model for new agents. */
  agentDefault: AcpRoute | null;
  /** Providers and their models as composed into `llm-pi-ai`. */
  providers: Map<string, ProfileProvider>;
  /** Raw `- id: llm-pi-ai` entry lines, reused verbatim in an overlay. */
  llmPiAiBlock: string[] | null;
}

interface TopLevelEntry {
  id: string;
  lines: string[];
}

function dshBinary(): string {
  const configured = process.env.DSH_BIN?.trim();
  return configured && configured.length > 0 ? configured : "dsh";
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if (first === '"' && last === '"') {
      try {
        return JSON.parse(value) as string;
      } catch {
        return value.slice(1, -1);
      }
    }
    if (first === "'" && last === "'") {
      return value.slice(1, -1).replace(/''/g, "'");
    }
  }
  return value;
}

function stripYamlComment(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) {
    return "";
  }
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0];
    let index = 1;
    for (; index < trimmed.length; index += 1) {
      if (quote === '"' && trimmed[index] === "\\") {
        index += 1;
        continue;
      }
      if (quote === "'" && trimmed[index] === "'" && trimmed[index + 1] === "'") {
        index += 1;
        continue;
      }
      if (trimmed[index] === quote) {
        break;
      }
    }
    return index < trimmed.length ? trimmed.slice(0, index + 1) : trimmed;
  }
  const comment = trimmed.indexOf(" #");
  return comment === -1 ? trimmed : trimmed.slice(0, comment).trim();
}

function scalarValue(value: string): string {
  return unquote(stripYamlComment(value));
}

function lineIndent(line: string): number {
  return line.length - line.trimStart().length;
}

function parseKeyValue(text: string): { key: string; value: string } | null {
  const separator = text.indexOf(":");
  if (separator <= 0) {
    return null;
  }
  return {
    key: unquote(text.slice(0, separator).trim()),
    value: text.slice(separator + 1).trim(),
  };
}

function splitFlowItems(inner: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let index = 0; index < inner.length; index += 1) {
    const char = inner[index];
    if (quote !== null) {
      current += char;
      if (quote === '"' && char === "\\" && index + 1 < inner.length) {
        current += inner[index + 1];
        index += 1;
        continue;
      }
      if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ",") {
      items.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim().length > 0) {
    items.push(current.trim());
  }
  return items;
}

function parseInlineList(value: string): string[] | null {
  const trimmed = stripYamlComment(value);
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    return null;
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) {
    return [];
  }
  return splitFlowItems(inner)
    .map((item) => scalarValue(item))
    .filter((item) => item.length > 0);
}

/**
 * Split `dsh --dump-config` into top-level entries. Nested rows (providers, models,
 * config fields) never start with `- id:` at column zero, so they stay inside their entry.
 */
function splitTopLevelEntries(dump: string): TopLevelEntry[] {
  const entries: TopLevelEntry[] = [];
  let current: TopLevelEntry | null = null;
  const finish = () => {
    if (current === null) {
      return;
    }
    while (current.lines.length > 0 && current.lines[current.lines.length - 1].trim() === "") {
      current.lines.pop();
    }
    current = null;
  };
  for (const rawLine of dump.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const rowMatch = /^- id:\s*(.*)$/.exec(line);
    if (rowMatch) {
      finish();
      current = { id: unquote(stripYamlComment(rowMatch[1])), lines: [line] };
      entries.push(current);
      continue;
    }
    if (current === null) {
      continue;
    }
    if (line.startsWith("# == ") || line.startsWith("- ")) {
      finish();
      continue;
    }
    current.lines.push(line);
  }
  finish();
  return entries;
}

function routeFromEntry(entry: TopLevelEntry | undefined): AcpRoute | null {
  if (entry === undefined) {
    return null;
  }
  let provider: string | undefined;
  let model: string | undefined;
  for (const line of entry.lines.slice(1)) {
    const field = /^\s{2,6}(provider|model):\s*(.*)$/.exec(line);
    if (!field) {
      continue;
    }
    const value = scalarValue(field[2]);
    if (value.length === 0) {
      continue;
    }
    if (field[1] === "provider") {
      provider = value;
    } else {
      model = value;
    }
  }
  return provider && model ? { provider, model } : null;
}

function entryName(entry: TopLevelEntry): string | null {
  for (const line of entry.lines.slice(1)) {
    if (lineIndent(line) !== 2) {
      continue;
    }
    const field = parseKeyValue(line.trim());
    if (field !== null && field.key === "name") {
      const value = scalarValue(field.value);
      return value.length > 0 ? value : null;
    }
  }
  return null;
}

/**
 * Parse one provider's config fields. `fieldIndent` is the column where `baseURL`,
 * `models`, and the other provider fields start: 8 under `llm-pi-ai.config.providers`,
 * 4 inside a standalone `@deepseek-ai/dsh-llm-pi-ai/provider` row.
 */
function parseProviderFields(
  fieldLines: string[],
  fieldIndent: number,
  name: string,
): ProfileProvider {
  const provider: ProfileProvider = { name, models: [], modelsDeclared: false };
  let currentModel: ProfileModel | null = null;
  let inModels = false;
  let inInput = false;
  let inDefaultInput = false;
  let inHeaders = false;
  for (const line of fieldLines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const indent = lineIndent(line);
    if (indent === fieldIndent) {
      inModels = false;
      inInput = false;
      inDefaultInput = false;
      inHeaders = false;
      currentModel = null;
      const field = parseKeyValue(trimmed);
      if (field === null) {
        continue;
      }
      if (field.key === "baseURL") {
        const value = scalarValue(field.value);
        if (value.length > 0) {
          provider.baseURL = value;
        }
      } else if (field.key === "apiKeyEnv") {
        const value = scalarValue(field.value);
        if (value.length > 0) {
          provider.apiKeyEnv = value;
        }
      } else if (field.key === "api") {
        const value = scalarValue(field.value);
        if (value.length > 0) {
          provider.api = value;
        }
      } else if (field.key === "defaultInput") {
        const inline = parseInlineList(field.value);
        if (inline !== null) {
          provider.defaultInput = inline;
        } else {
          inDefaultInput = true;
        }
      } else if (field.key === "headers") {
        if (stripYamlComment(field.value) === "{}") {
          provider.headers = {};
        } else {
          inHeaders = true;
        }
      } else if (field.key === "models") {
        provider.modelsDeclared = true;
        const inline = parseInlineList(field.value);
        if (inline === null) {
          inModels = true;
        } else if (inline.length === 0) {
          provider.models = [];
          inModels = true;
        }
      }
      continue;
    }

    if (indent === fieldIndent + 2) {
      currentModel = null;
      inInput = false;
      if (inModels && trimmed.startsWith("- ")) {
        const field = parseKeyValue(trimmed.slice(2).trim());
        if (field !== null && field.key === "id") {
          const id = scalarValue(field.value);
          if (id.length > 0) {
            currentModel = { id, input: [] };
            provider.models.push(currentModel);
          }
        }
        continue;
      }
      if (inDefaultInput && trimmed.startsWith("- ")) {
        const item = scalarValue(trimmed.slice(2));
        if (item.length > 0) {
          provider.defaultInput ??= [];
          provider.defaultInput.push(item);
        }
        continue;
      }
      if (inHeaders) {
        const field = parseKeyValue(trimmed);
        if (field !== null) {
          const value = scalarValue(field.value);
          if (value.length > 0) {
            provider.headers ??= {};
            provider.headers[field.key] = value;
          }
        }
        continue;
      }
      continue;
    }

    if (currentModel === null) {
      continue;
    }
    if (indent === fieldIndent + 4) {
      inInput = false;
      const field = parseKeyValue(trimmed);
      if (field === null) {
        continue;
      }
      if (field.key === "input") {
        const inline = parseInlineList(field.value);
        if (inline !== null) {
          currentModel.input = inline;
        } else {
          inInput = true;
        }
      } else if (field.key === "name") {
        const value = scalarValue(field.value);
        if (value.length > 0) {
          currentModel.name = value;
        }
      } else if (field.key === "contextWindow") {
        const value = Number(scalarValue(field.value));
        if (Number.isFinite(value)) {
          currentModel.contextWindow = value;
        }
      } else if (field.key === "maxTokens") {
        const value = Number(scalarValue(field.value));
        if (Number.isFinite(value)) {
          currentModel.maxTokens = value;
        }
      }
      continue;
    }

    if (inInput && indent === fieldIndent + 6 && trimmed.startsWith("- ")) {
      const item = scalarValue(trimmed.slice(2));
      if (item.length > 0) {
        currentModel.input.push(item);
      }
    }
  }
  return provider;
}

function providersBlockRange(blockLines: string[]): { start: number; end: number } | null {
  for (let index = 1; index < blockLines.length; index += 1) {
    const line = blockLines[index];
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || lineIndent(line) !== 4) {
      continue;
    }
    const field = parseKeyValue(trimmed);
    if (field === null || field.key !== "providers" || scalarValue(field.value) !== "") {
      continue;
    }
    let end = blockLines.length;
    for (let next = index + 1; next < blockLines.length; next += 1) {
      const nextLine = blockLines[next];
      const nextTrimmed = nextLine.trim();
      if (nextTrimmed.length === 0 || nextTrimmed.startsWith("#")) {
        continue;
      }
      if (lineIndent(nextLine) <= 4) {
        end = next;
        break;
      }
    }
    return { start: index + 1, end };
  }
  return null;
}

function parseProvidersDict(blockLines: string[]): Map<string, ProfileProvider> {
  const providers = new Map<string, ProfileProvider>();
  const range = providersBlockRange(blockLines);
  if (range === null) {
    return providers;
  }
  let currentName: string | null = null;
  let currentLines: string[] = [];
  const flush = () => {
    if (currentName !== null) {
      providers.set(currentName, parseProviderFields(currentLines, 8, currentName));
    }
    currentName = null;
    currentLines = [];
  };
  for (const line of blockLines.slice(range.start, range.end)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      if (currentName !== null) {
        currentLines.push(line);
      }
      continue;
    }
    const indent = lineIndent(line);
    if (indent === 6) {
      flush();
      const field = parseKeyValue(trimmed);
      if (field !== null && scalarValue(field.value) === "") {
        currentName = field.key;
      }
      continue;
    }
    if (indent < 6) {
      flush();
      continue;
    }
    if (currentName !== null) {
      currentLines.push(line);
    }
  }
  flush();
  return providers;
}

function parseProviderRow(entry: TopLevelEntry): ProfileProvider | null {
  if (entryName(entry) !== "@deepseek-ai/dsh-llm-pi-ai/provider") {
    return null;
  }
  for (const line of entry.lines.slice(1)) {
    if (lineIndent(line) === 2) {
      const field = parseKeyValue(line.trim());
      if (field !== null && field.key === "disabled" && scalarValue(field.value) === "true") {
        return null;
      }
    }
  }
  let configIndex = -1;
  let configEnd = entry.lines.length;
  for (let index = 1; index < entry.lines.length; index += 1) {
    const line = entry.lines[index];
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || lineIndent(line) !== 2) {
      continue;
    }
    const field = parseKeyValue(trimmed);
    if (field === null || field.key !== "config" || scalarValue(field.value) !== "") {
      continue;
    }
    configIndex = index;
    for (let end = index + 1; end < entry.lines.length; end += 1) {
      const next = entry.lines[end];
      const nextTrimmed = next.trim();
      if (nextTrimmed.length === 0 || nextTrimmed.startsWith("#")) {
        continue;
      }
      if (lineIndent(next) <= 2) {
        configEnd = end;
        break;
      }
    }
    break;
  }
  if (configIndex === -1) {
    return null;
  }
  const configLines = entry.lines.slice(configIndex + 1, configEnd);
  let providerName: string | null = null;
  for (const line of configLines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || lineIndent(line) !== 4) {
      continue;
    }
    const field = parseKeyValue(trimmed);
    if (field !== null && field.key === "provider") {
      const value = scalarValue(field.value);
      if (value.length > 0) {
        providerName = value;
      }
      break;
    }
  }
  if (providerName === null) {
    return null;
  }
  const provider = parseProviderFields(configLines, 4, providerName);
  provider.rowBlock = entry.lines;
  return provider;
}

/**
 * Read the composed profile rows that decide the ACP route, plus the `llm-pi-ai` model
 * lists needed to check whether the named model is actually declared. Both the
 * `llm-pi-ai.config.providers` dict and standalone provider rows are read in composed
 * order, so the last declaration of a route wins exactly as it does in DSH.
 *
 * `dsh --dump-config` prints one YAML document with a comment per layer; only top-level
 * `- id:` rows are considered, so provider entries nested under `llm` never match. The
 * rows themselves carry `provider`/`model` as plain scalars a few levels deep.
 */
export function parseProfileRoutes(dump: string): ProfileRoutes {
  const entries = splitTopLevelEntries(dump);
  const byId = new Map<string, TopLevelEntry>();
  const providers = new Map<string, ProfileProvider>();
  for (const entry of entries) {
    if (entry.id === "acp" || entry.id === "agent-default-model" || entry.id === "llm-pi-ai") {
      byId.set(entry.id, entry);
    }
    if (entry.id === "llm-pi-ai") {
      for (const [name, provider] of parseProvidersDict(entry.lines)) {
        providers.set(name, provider);
      }
    } else if (entryName(entry) === "@deepseek-ai/dsh-llm-pi-ai/provider") {
      const provider = parseProviderRow(entry);
      if (provider !== null) {
        providers.set(provider.name, provider);
      }
    }
  }
  const llm = byId.get("llm-pi-ai");
  return {
    acp: routeFromEntry(byId.get("acp")),
    agentDefault: routeFromEntry(byId.get("agent-default-model")),
    providers,
    llmPiAiBlock: llm === undefined ? null : llm.lines,
  };
}

async function dumpProfile(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(dshBinary(), ["--profile", PROFILE, "--dump-config"], {
      timeout: DUMP_TIMEOUT_MS,
      maxBuffer: DUMP_MAX_BYTES,
    });
    return stdout;
  } catch {
    // Older DSH builds without `--dump-config`, a broken profile, or a timeout: without a
    // route to point at, the provider simply stays text-only.
    return null;
  }
}

/**
 * Composed profile routes, dumped fresh on every call.
 *
 * The profile is mutable while the daemon runs: magpie and other integrations rewrite
 * `agent-default-model` and the provider model lists (for example, after a model id moves
 * to another provider). A dump cached for the process lifetime would keep pointing
 * verification at a route that no longer exists and hide the profile's current route from
 * every later connection until the plugin is reloaded. `--dump-config` neither starts the
 * app nor imports settings, and only runs when the current route reports no image support.
 */
export async function readProfileRoutes(): Promise<ProfileRoutes | null> {
  const dump = await dumpProfile();
  return dump === null ? null : parseProfileRoutes(dump);
}

function envRoute(): AcpRoute | null {
  const provider = process.env.DSH_ACP_PROVIDER?.trim();
  const model = process.env.DSH_ACP_MODEL?.trim();
  return provider && model ? { provider, model } : null;
}

export function sameRoute(left: AcpRoute | null, right: AcpRoute | null): boolean {
  return left !== null && right !== null && left.provider === right.provider && left.model === right.model;
}

export function routeLabel(route: AcpRoute | null): string {
  return route === null ? "unknown" : `${route.provider}/${route.model}`;
}

function findProfileModel(provider: ProfileProvider, route: AcpRoute): ProfileModel | null {
  return provider.models.find((model) => model.id === route.model) ?? null;
}

function effectiveInput(provider: ProfileProvider, model: ProfileModel): string[] {
  if (model.input.length > 0) {
    return model.input;
  }
  return provider.defaultInput !== undefined && provider.defaultInput.length > 0 ? provider.defaultInput : [];
}

function modelSupportsImage(provider: ProfileProvider, model: ProfileModel): boolean {
  return effectiveInput(provider, model).includes("image");
}

function modelTokens(value: string): Set<string> {
  return new Set(
    value
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((token) => token.length >= 2),
  );
}

function overlapScore(candidateModel: string, model: string): number {
  const left = modelTokens(candidateModel);
  const right = modelTokens(model);
  let score = 0;
  for (const token of left) {
    if (right.has(token)) {
      score += 1;
    }
  }
  return score;
}

/**
 * Pick an image-capable model already declared by the profile when the configured default
 * cannot carry images. The ACP route is only the capability advertisement; Paseo still
 * selects the session's real model in `session.open`, so any declared image model works.
 */
function pickFallbackModel(
  providers: Map<string, ProfileProvider>,
  wanted: AcpRoute | null,
  acp: AcpRoute | null,
): AcpRoute | null {
  const candidates: Array<{ provider: string; model: ProfileModel; sameProvider: boolean; score: number }> = [];
  for (const [providerName, provider] of providers) {
    for (const model of provider.models) {
      if (!modelSupportsImage(provider, model)) {
        continue;
      }
      if (acp !== null && acp.provider === providerName && acp.model === model.id) {
        continue;
      }
      candidates.push({
        provider: providerName,
        model,
        sameProvider: wanted !== null && wanted.provider === providerName,
        score: wanted === null ? 0 : overlapScore(wanted.model, model.id),
      });
    }
  }
  if (candidates.length === 0) {
    return null;
  }
  candidates.sort((left, right) => {
    if (left.sameProvider !== right.sameProvider) {
      return left.sameProvider ? -1 : 1;
    }
    if (left.score !== right.score) {
      return right.score - left.score;
    }
    return 0;
  });
  return { provider: candidates[0].provider, model: candidates[0].model.id };
}

function readEnvValue(name: string): string | null {
  const fromProcess = process.env[name]?.trim();
  if (fromProcess) {
    return fromProcess;
  }
  const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  for (const file of [join(dshHome, ".env"), join(process.cwd(), ".env")]) {
    try {
      const text = readFileSync(file, "utf8");
      for (const rawLine of text.split(/\r?\n/)) {
        let line = rawLine.trim();
        if (line.length === 0 || line.startsWith("#")) {
          continue;
        }
        if (/^export\s+/.test(line)) {
          line = line.replace(/^export\s+/, "").trim();
        }
        const equals = line.indexOf("=");
        if (equals <= 0) {
          continue;
        }
        const key = line.slice(0, equals).trim();
        if (key !== name) {
          continue;
        }
        let value = line.slice(equals + 1).trim();
        if (value.startsWith('"') || value.startsWith("'")) {
          const quote = value[0];
          let end = 1;
          for (; end < value.length; end += 1) {
            if (quote === '"' && value[end] === "\\") {
              end += 1;
              continue;
            }
            if (value[end] === quote) {
              break;
            }
          }
          value = end < value.length ? value.slice(1, end) : value.slice(1);
        } else {
          const comment = value.indexOf(" #");
          if (comment !== -1) {
            value = value.slice(0, comment).trim();
          }
        }
        if (value.length > 0) {
          return value;
        }
      }
    } catch {
      // Missing or unreadable .env: the catalog fetch may still work without a key.
    }
  }
  return null;
}

function providerModelsUrl(provider: ProfileProvider, api: string): string | null {
  const base = provider.baseURL?.trim().replace(/\/+$/, "");
  if (!base) {
    return null;
  }
  if (api === "google-generative-ai") {
    return `${base}/models?pageSize=1000`;
  }
  if (api === "anthropic-messages") {
    const root = base.endsWith("/v1") ? base.slice(0, -3) : base;
    return `${root}/v1/models?limit=1000`;
  }
  if (api === "openai-completions" || api === "openai-responses") {
    return `${base}/models`;
  }
  return null;
}

function normalizeModalities(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const normalized = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.toLowerCase());
  const unique = [...new Set(normalized)].filter((item) => item === "text" || item === "image");
  return unique.length > 0 ? unique : null;
}

/**
 * Return the catalog's explicit input modalities, or null when the endpoint says nothing.
 * An empty list is treated as "no answer" just as DSH's pi-ai catalog does.
 */
function catalogModalities(entry: Record<string, unknown>): string[] | null {
  const modalities = entry.modalities;
  if (Array.isArray(modalities)) {
    const normalized = normalizeModalities(modalities);
    if (normalized !== null) {
      return normalized;
    }
  } else if (modalities !== null && typeof modalities === "object" && !Array.isArray(modalities)) {
    const normalized = normalizeModalities((modalities as { input?: unknown }).input);
    if (normalized !== null) {
      return normalized;
    }
  }
  for (const value of [entry.inputModalities, entry.input_modalities, entry.input]) {
    const normalized = normalizeModalities(value);
    if (normalized !== null) {
      return normalized;
    }
  }
  const architecture = entry.architecture;
  if (architecture !== null && typeof architecture === "object" && !Array.isArray(architecture)) {
    const normalized = normalizeModalities((architecture as { input_modalities?: unknown }).input_modalities);
    if (normalized !== null) {
      return normalized;
    }
  }
  const capabilities = entry.capabilities;
  if (capabilities !== null && typeof capabilities === "object" && !Array.isArray(capabilities)) {
    const caps = capabilities as Record<string, unknown>;
    if (caps.vision === true || caps.image_input === true || caps.image === true) {
      return ["text", "image"];
    }
  }
  if (entry.supports_vision === true || entry.supports_image_input === true) {
    return ["text", "image"];
  }
  return null;
}

interface CatalogRow {
  id: string;
  entry: Record<string, unknown>;
}

function catalogRows(payload: unknown, api: string): CatalogRow[] {
  const rows: CatalogRow[] = [];
  if (api === "google-generative-ai") {
    const models = (payload as { models?: unknown } | null)?.models;
    if (!Array.isArray(models)) {
      return rows;
    }
    for (const raw of models) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        continue;
      }
      const entry = raw as Record<string, unknown>;
      const methods = entry.supportedGenerationMethods;
      if (Array.isArray(methods) && !methods.includes("generateContent")) {
        continue;
      }
      const id = typeof entry.name === "string" ? entry.name.replace(/^models\//, "") : "";
      if (id.length > 0) {
        rows.push({ id, entry });
      }
    }
    return rows;
  }
  const listing = payload as { data?: unknown; models?: unknown } | null;
  const push = (raw: unknown, keyId?: string) => {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      return;
    }
    const entry = raw as Record<string, unknown>;
    const id =
      keyId !== undefined && keyId.length > 0
        ? keyId
        : typeof entry.id === "string" && entry.id.length > 0
          ? entry.id
          : "";
    if (id.length > 0) {
      rows.push({ id, entry });
    }
  };
  if (Array.isArray(listing?.data)) {
    for (const raw of listing.data) {
      push(raw);
    }
    return rows;
  }
  if (Array.isArray(listing?.models)) {
    for (const raw of listing.models) {
      push(raw);
    }
    return rows;
  }
  if (listing?.models !== null && typeof listing?.models === "object") {
    for (const [key, raw] of Object.entries(listing.models as Record<string, unknown>)) {
      push(raw, key);
    }
  }
  return rows;
}

function positiveInt(...candidates: unknown[]): number | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate > 0) {
      return candidate;
    }
  }
  return undefined;
}

function catalogLabel(entry: Record<string, unknown>, fallback: string): string {
  for (const key of ["display_name", "name", "displayName", "magpie_label"]) {
    const value = entry[key];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
  }
  return fallback;
}

function catalogReasoningEfforts(entry: Record<string, unknown>): Record<string, string> | undefined {
  if (entry.reasoning === false) {
    return undefined;
  }
  const candidates = [
    Array.isArray(entry.reasoning_levels) ? entry.reasoning_levels : null,
    Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels : null,
  ].filter((value): value is unknown[] => value !== null && value.length > 0);
  const reasoningEfforts: Record<string, string> = {};
  const rawLevels = candidates[0];
  if (rawLevels !== undefined) {
    for (const item of rawLevels) {
      const level =
        typeof item === "string"
          ? item
          : item !== null &&
              typeof item === "object" &&
              !Array.isArray(item) &&
              typeof (item as { effort?: unknown }).effort === "string"
            ? (item as { effort: string }).effort
            : null;
      if (level === null || level.length === 0) {
        continue;
      }
      if (level === "none" || level === "off") {
        reasoningEfforts.off = "none";
      } else {
        reasoningEfforts[level] = level;
      }
    }
  }
  return Object.keys(reasoningEfforts).length > 0 ? reasoningEfforts : undefined;
}

function catalogModel(entry: Record<string, unknown>, id: string, input: string[]): ProfileModel {
  const limit = entry.limit as { context?: unknown; output?: unknown } | null | undefined;
  const topProvider = entry.top_provider as { max_completion_tokens?: unknown } | null | undefined;
  const contextWindow = positiveInt(
    entry.context_window,
    entry.contextWindow,
    entry.context_length,
    entry.max_input_tokens,
    limit?.context,
    entry.inputTokenLimit,
  );
  const maxTokens = positiveInt(
    entry.max_output_tokens,
    entry.maxOutputTokens,
    entry.maxTokens,
    entry.max_tokens,
    limit?.output,
    topProvider?.max_completion_tokens,
    entry.outputTokenLimit,
  );
  const model: ProfileModel = { id, input, name: catalogLabel(entry, id) };
  if (contextWindow !== undefined) {
    model.contextWindow = contextWindow;
  }
  if (maxTokens !== undefined) {
    model.maxTokens = maxTokens;
  }
  const reasoningEfforts = catalogReasoningEfforts(entry);
  if (reasoningEfforts !== undefined) {
    model.reasoningEfforts = reasoningEfforts;
  }
  return model;
}

/**
 * Ask the provider's model catalog whether `modelId` still exists and declares image
 * input. The request follows DSH's own pi-ai discovery endpoints and authentication.
 * Only an explicit image capability (or a provider `defaultInput` that explicitly grants
 * image input when the catalog stays silent) is accepted: adding a phantom text-only model
 * back to the profile would merely turn a capability error into a prompt-time failure.
 */
async function resolveFromProviderCatalog(provider: ProfileProvider, modelId: string): Promise<ProfileModel | null> {
  const api = provider.api?.trim();
  if (!api) {
    return null;
  }
  const url = providerModelsUrl(provider, api);
  if (url === null) {
    return null;
  }
  const apiKey = provider.apiKeyEnv ? readEnvValue(provider.apiKeyEnv) : null;
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(provider.headers ?? {})) {
    headers[key.toLowerCase()] = value;
  }
  headers.accept = "application/json";
  if (api === "anthropic-messages") {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) {
      headers["x-api-key"] = apiKey;
    }
  } else if (api === "google-generative-ai") {
    if (apiKey) {
      headers["x-goog-api-key"] = apiKey;
    }
  } else if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
    if (!response.ok) {
      return null;
    }
    const declaredLength = Number(response.headers.get("content-length") ?? Number.NaN);
    if (Number.isFinite(declaredLength) && declaredLength > CATALOG_MAX_BYTES) {
      return null;
    }
    const text = await response.text();
    if (text.length > CATALOG_MAX_BYTES) {
      return null;
    }
    const payload = JSON.parse(text) as unknown;
    const found = catalogRows(payload, api).find((row) => row.id === modelId);
    if (found === undefined) {
      return null;
    }
    const declared = catalogModalities(found.entry);
    let input: string[];
    if (declared !== null) {
      if (!declared.includes("image")) {
        return null;
      }
      input = declared;
    } else if (provider.defaultInput?.includes("image")) {
      input = [...provider.defaultInput];
    } else {
      return null;
    }
    return catalogModel(found.entry, found.id, input);
  } catch {
    return null;
  }
}

let patchDirectory: string | null = null;
/**
 * What this process learned from its overlay attempts: the candidate that really restored
 * image prompts, or the candidate that just failed and when. Kept so later connections
 * start on a proven route instead of paying for the retry, while a failed candidate is
 * retried after a cooldown — a gateway that was down during the first `initialize` must
 * not keep the provider text-only for the rest of the process lifetime.
 */
let routeMemory: { candidate: RouteCandidate | null; key: string; at: number } | null = null;

function routeKey(route: AcpRoute): string {
  return `${route.provider}\u0000${route.model}`;
}

function overlayDirectory(): string {
  patchDirectory ??= mkdtempSync(join(tmpdir(), "paseo-dsh-tui-"));
  return patchDirectory;
}

function renderOverlay(route: AcpRoute): string {
  const entry = renderAcpEntry(route);
  return [
    "# Temporary overlay written by paseo-plugin-dsh-tui.",
    "# It re-points the ACP row at a route that declares image input; DSH's own configuration is untouched.",
    ...entry,
    "",
  ].join("\n");
}

function renderAcpEntry(route: AcpRoute): string[] {
  return [
    "- id: acp",
    "  config:",
    `    provider: ${JSON.stringify(route.provider)}`,
    `    model: ${JSON.stringify(route.model)}`,
  ];
}

function renderModelLines(model: ProfileModel, baseIndent: number): string[] {
  const pad = " ".repeat(baseIndent);
  const lines = [`${pad}- id: ${JSON.stringify(model.id)}`];
  if (model.name !== undefined && model.name.length > 0) {
    lines.push(`${pad}  name: ${JSON.stringify(model.name)}`);
  }
  if (model.contextWindow !== undefined) {
    lines.push(`${pad}  contextWindow: ${model.contextWindow}`);
  }
  if (model.maxTokens !== undefined) {
    lines.push(`${pad}  maxTokens: ${model.maxTokens}`);
  }
  const input = model.input.length > 0 ? model.input : ["text", "image"];
  lines.push(`${pad}  input:`);
  for (const item of input) {
    lines.push(`${pad}    - ${JSON.stringify(item)}`);
  }
  if (model.reasoningEfforts !== undefined) {
    const entries = Object.entries(model.reasoningEfforts);
    if (entries.length > 0) {
      lines.push(`${pad}  reasoningEfforts:`);
      for (const [key, value] of entries) {
        lines.push(`${pad}    ${JSON.stringify(key)}: ${JSON.stringify(value)}`);
      }
    }
  }
  return lines;
}

/**
 * Insert one model entry into a provider's config fields. `fieldIndent` is the column
 * where `models:` lives: 8 under `llm-pi-ai.config.providers`, 4 in a provider row.
 * The scan stops at the next sibling field so a nested config block that follows
 * `models` cannot swallow the insertion.
 */
function insertModelIntoProviderFields(
  fieldLines: string[],
  fieldIndent: number,
  model: ProfileModel,
): string[] | null {
  let modelsIndex = -1;
  let modelsEnd = fieldLines.length;
  for (let index = 0; index < fieldLines.length; index += 1) {
    const line = fieldLines[index];
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || lineIndent(line) !== fieldIndent) {
      continue;
    }
    const field = parseKeyValue(trimmed);
    if (field === null || field.key !== "models") {
      continue;
    }
    modelsIndex = index;
    for (let end = index + 1; end < fieldLines.length; end += 1) {
      const next = fieldLines[end];
      const nextTrimmed = next.trim();
      if (nextTrimmed.length === 0 || nextTrimmed.startsWith("#")) {
        continue;
      }
      if (lineIndent(next) <= fieldIndent) {
        modelsEnd = end;
        break;
      }
    }
    break;
  }

  const rendered = renderModelLines(model, fieldIndent + 2);
  if (modelsIndex === -1) {
    return [...fieldLines, `${" ".repeat(fieldIndent)}models:`, ...rendered];
  }

  const modelsField = parseKeyValue(fieldLines[modelsIndex].trim());
  const inline = modelsField === null ? null : parseInlineList(modelsField.value);
  if (inline !== null) {
    if (inline.length > 0) {
      return null;
    }
    return [
      ...fieldLines.slice(0, modelsIndex),
      `${" ".repeat(fieldIndent)}models:`,
      ...rendered,
      ...fieldLines.slice(modelsIndex + 1),
    ];
  }
  if (modelsField !== null && stripYamlComment(modelsField.value).length > 0) {
    return null;
  }

  let insertAt = modelsIndex + 1;
  for (let index = modelsIndex + 1; index < modelsEnd; index += 1) {
    const line = fieldLines[index];
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    if (lineIndent(line) >= fieldIndent + 2) {
      insertAt = index + 1;
    }
  }
  return [...fieldLines.slice(0, insertAt), ...rendered, ...fieldLines.slice(insertAt)];
}

function insertModelIntoProviderRow(blockLines: string[], model: ProfileModel): string[] | null {
  let configIndex = -1;
  let configEnd = blockLines.length;
  for (let index = 1; index < blockLines.length; index += 1) {
    const line = blockLines[index];
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || lineIndent(line) !== 2) {
      continue;
    }
    const field = parseKeyValue(trimmed);
    if (field === null || field.key !== "config" || scalarValue(field.value) !== "") {
      continue;
    }
    configIndex = index;
    for (let end = index + 1; end < blockLines.length; end += 1) {
      const next = blockLines[end];
      const nextTrimmed = next.trim();
      if (nextTrimmed.length === 0 || nextTrimmed.startsWith("#")) {
        continue;
      }
      if (lineIndent(next) <= 2) {
        configEnd = end;
        break;
      }
    }
    break;
  }
  if (configIndex === -1) {
    return null;
  }
  const updated = insertModelIntoProviderFields(blockLines.slice(configIndex + 1, configEnd), 4, model);
  if (updated === null) {
    return null;
  }
  return [...blockLines.slice(0, configIndex + 1), ...updated, ...blockLines.slice(configEnd)];
}

function insertModelIntoDictProvider(
  blockLines: string[],
  providerName: string,
  model: ProfileModel,
): string[] | null {
  const range = providersBlockRange(blockLines);
  if (range === null) {
    return null;
  }
  let providerIndex = -1;
  let providerEnd = range.end;
  for (let index = range.start; index < range.end; index += 1) {
    const line = blockLines[index];
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const indent = lineIndent(line);
    if (indent === 6) {
      if (providerIndex !== -1) {
        providerEnd = index;
        break;
      }
      const field = parseKeyValue(trimmed);
      if (field !== null && field.key === providerName && scalarValue(field.value) === "") {
        providerIndex = index;
      }
    }
  }
  if (providerIndex === -1) {
    return null;
  }
  const updated = insertModelIntoProviderFields(blockLines.slice(providerIndex + 1, providerEnd), 8, model);
  if (updated === null) {
    return null;
  }
  return [...blockLines.slice(0, providerIndex + 1), ...updated, ...blockLines.slice(providerEnd)];
}

/**
 * Build a full-entry overlay for a provider whose `models` list omitted the
 * `agent-default-model` entry. A `--patch` config override replaces the whole entry, so
 * the overlay carries the composed provider block verbatim and only appends the missing
 * model. Provider rows are re-declared by their own id; dict providers reuse the
 * `llm-pi-ai` block.
 */
function renderOverlayWithModel(
  profile: ProfileRoutes,
  provider: ProfileProvider,
  model: ProfileModel,
  route: AcpRoute,
): string | null {
  let block: string[] | null = null;
  if (provider.rowBlock !== undefined) {
    block = insertModelIntoProviderRow(provider.rowBlock, model);
  } else if (profile.llmPiAiBlock !== null) {
    block = insertModelIntoDictProvider(profile.llmPiAiBlock, provider.name, model);
  }
  if (block === null) {
    return null;
  }
  return [
    "# Temporary overlay written by paseo-plugin-dsh-tui.",
    "# It adds a model named by agent-default-model that the profile model list omitted,",
    "# and re-points the ACP row at it; DSH's own configuration is untouched.",
    ...block,
    ...renderAcpEntry(route),
    "",
  ].join("\n");
}

function overlayFor(route: AcpRoute, source: RouteSource, overlayBody?: string): RouteCandidate {
  const directory = overlayDirectory();
  const body = overlayBody ?? renderOverlay(route);
  const digest = createHash("sha1").update(body).digest("hex").slice(0, 12);
  const patchPath = join(directory, `acp-${digest}.yml`);
  if (!existsSync(patchPath)) {
    writeFileSync(patchPath, body, { encoding: "utf8", mode: 0o600 });
  }
  return { ...route, source, patchPath };
}

/**
 * The route to try when the profile's own ACP route does not advertise images.
 *
 * `DSH_ACP_PROVIDER`/`DSH_ACP_MODEL` win when both are set. Otherwise the profile's
 * `agent-default-model` is used. When that model is missing from the composed provider
 * list, the provider catalog is consulted first: a model that still exists there and
 * declares image input is added back through the overlay. If the named model is stale or
 * text-only, another image-capable model already in the profile is used for the capability
 * overlay, so a renamed gateway model does not leave the provider permanently text-only.
 */
export async function resolveImageRouteCandidate(
  profileOverride?: ProfileRoutes | null,
): Promise<RouteCandidate | null> {
  const profile = profileOverride === undefined ? await readProfileRoutes() : profileOverride;
  if (profile === null) {
    return null;
  }
  const configured = envRoute();
  const wanted = configured ?? profile.agentDefault;
  if (wanted === null) {
    return null;
  }

  const provider = profile.providers.get(wanted.provider);
  const wantedModel = provider === undefined ? null : findProfileModel(provider, wanted);
  if (provider !== undefined && wantedModel !== null && modelSupportsImage(provider, wantedModel)) {
    return sameRoute(wanted, profile.acp)
      ? null
      : overlayFor(wanted, configured ? "env" : "agent-default-model");
  }

  if (provider !== undefined && wantedModel === null && provider.modelsDeclared) {
    const catalogModel = await resolveFromProviderCatalog(provider, wanted.model);
    if (catalogModel !== null) {
      const overlay = renderOverlayWithModel(profile, provider, catalogModel, wanted);
      if (overlay !== null) {
        return overlayFor(wanted, configured ? "env-catalog" : "agent-default-model-catalog", overlay);
      }
    }
  }

  const fallback = pickFallbackModel(profile.providers, wanted, profile.acp);
  if (fallback === null || sameRoute(fallback, profile.acp)) {
    return null;
  }
  return overlayFor(fallback, "profile-fallback");
}

/** A route an earlier connection proved image-capable, for a spawn that needs no retry. */
export function preferredImageRoute(): RouteCandidate | null {
  return routeMemory?.candidate ?? null;
}

/** True while this exact candidate failed recently enough that retrying it is not worth a restart. */
export function imageRouteExhausted(candidate: RouteCandidate): boolean {
  if (routeMemory === null || routeMemory.candidate !== null) {
    return false;
  }
  if (routeMemory.key !== routeKey(candidate)) {
    return false;
  }
  return Date.now() - routeMemory.at < FAILURE_COOLDOWN_MS;
}

/** Records a route that really restored image prompts, for the connections that follow. */
export function rememberImageRoute(candidate: RouteCandidate): void {
  routeMemory = { candidate, key: routeKey(candidate), at: Date.now() };
}

/** Records a candidate that did not restore image prompts, for the cooldown window. */
export function rememberImageRouteFailure(candidate: RouteCandidate): void {
  routeMemory = { candidate: null, key: routeKey(candidate), at: Date.now() };
}

/** Removes every overlay this process wrote; the plugin calls it on unload. */
export function cleanupRoutePatches(): void {
  const directory = patchDirectory;
  patchDirectory = null;
  if (directory !== null) {
    rmSync(directory, { recursive: true, force: true });
  }
}

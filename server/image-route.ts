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
 * Nothing here edits DSH's configuration: the overlay is a temporary file under the OS
 * temp directory, passed to the child as `--patch`, and removed when the plugin unloads.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** The profile Paseo runs (`dsh acp` is shorthand for `dsh --profile acp`). */
const PROFILE = "acp";
const DUMP_TIMEOUT_MS = 20_000;
const DUMP_MAX_BYTES = 16 * 1024 * 1024;

export interface AcpRoute {
  provider: string;
  model: string;
}

/** A route the transport may hand the child as a `--patch` overlay. */
export interface RouteCandidate extends AcpRoute {
  /** Where the pair came from, shown by `/status`. */
  source: "env" | "agent-default-model";
  /** Overlay file path passed to `dsh acp --patch <path>`. */
  patchPath: string;
}

export interface ProfileRoutes {
  /** The route the profile currently composes onto the `acp` row. */
  acp: AcpRoute | null;
  /** The profile's own default model for new agents. */
  agentDefault: AcpRoute | null;
}

function dshBinary(): string {
  const configured = process.env.DSH_BIN?.trim();
  return configured && configured.length > 0 ? configured : "dsh";
}

function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    const last = value[value.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return value.slice(1, -1);
    }
  }
  return value;
}

/**
 * Read the two flat rows of the composed profile that decide the ACP route.
 *
 * `dsh --dump-config` prints one YAML document with a comment per layer; only top-level
 * `- id:` rows are considered, so provider entries nested under `llm` never match. The
 * rows themselves carry `provider`/`model` as plain scalars a few levels deep.
 */
export function parseProfileRoutes(dump: string): ProfileRoutes {
  const wanted = new Set(["acp", "agent-default-model"]);
  const found = new Map<string, { provider?: string; model?: string }>();
  let current: string | null = null;
  for (const rawLine of dump.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const rowMatch = /^- id:\s*(.*)$/.exec(line);
    if (rowMatch) {
      const id = unquote(rowMatch[1].trim());
      current = wanted.has(id) ? id : null;
      if (current !== null) {
        found.set(current, {});
      }
      continue;
    }
    if (current === null) {
      continue;
    }
    const field = /^\s{2,6}(provider|model):\s*(.*)$/.exec(line);
    if (!field) {
      continue;
    }
    const value = unquote(field[2].trim());
    const entry = found.get(current);
    if (entry !== undefined && value.length > 0) {
      if (field[1] === "provider") {
        entry.provider = value;
      } else {
        entry.model = value;
      }
    }
  }
  const routeOf = (id: string): AcpRoute | null => {
    const entry = found.get(id);
    return entry?.provider && entry.model ? { provider: entry.provider, model: entry.model } : null;
  };
  return { acp: routeOf("acp"), agentDefault: routeOf("agent-default-model") };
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

let patchDirectory: string | null = null;
/** How long a candidate that failed verification is skipped before another connection tries it. */
const FAILURE_COOLDOWN_MS = 10 * 60_000;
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
  return [
    "# Temporary overlay written by paseo-plugin-dsh-tui.",
    "# It re-points the ACP row at a route that declares image input; DSH's own configuration is untouched.",
    "- id: acp",
    "  config:",
    `    provider: ${JSON.stringify(route.provider)}`,
    `    model: ${JSON.stringify(route.model)}`,
    "",
  ].join("\n");
}

function overlayFor(route: AcpRoute, source: RouteCandidate["source"]): RouteCandidate {
  const directory = overlayDirectory();
  const digest = createHash("sha1").update(`${route.provider}\n${route.model}`).digest("hex").slice(0, 12);
  const patchPath = join(directory, `acp-${digest}.yml`);
  if (!existsSync(patchPath)) {
    writeFileSync(patchPath, renderOverlay(route), { encoding: "utf8", mode: 0o600 });
  }
  return { ...route, source, patchPath };
}

/**
 * The route to try when the profile's own ACP route does not advertise images.
 *
 * `DSH_ACP_PROVIDER`/`DSH_ACP_MODEL` win when both are set. Otherwise the profile's
 * `agent-default-model` is used, because that is the model the profile already means to
 * run; it is skipped when it is the same pair the `acp` row already composes.
 */
export async function resolveImageRouteCandidate(): Promise<RouteCandidate | null> {
  const profile = await readProfileRoutes();
  const configured = envRoute();
  if (configured) {
    return sameRoute(configured, profile?.acp ?? null) ? null : overlayFor(configured, "env");
  }
  const fallback = profile?.agentDefault ?? null;
  if (fallback === null) {
    return null;
  }
  return sameRoute(fallback, profile?.acp ?? null) ? null : overlayFor(fallback, "agent-default-model");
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

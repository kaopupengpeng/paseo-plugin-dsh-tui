/**
 * ACP transport for `dsh acp` that owns the child process instead of letting Paseo spawn
 * it (`runAcpProvider` connector mode). Owning the process buys three things the plain
 * command mode cannot offer:
 *
 *  1. **Permission modes.** `DSH_PERMISSION_MODE` is baked into the profile at composition
 *     time, so the transport re-creates the native session inside a freshly spawned child
 *     whenever a mode switch happens before the first user turn. DSH writes the sandbox and
 *     approval policy into the session log at creation, so a resumed session keeps its old
 *     policy; a session with history therefore refuses the switch and says why.
 *  2. **Modes in the ACP surface.** DSH advertises no `modes` and has no `session/set_mode`
 *     handler. The transport injects a synthetic `modes` block into the `session/new`
 *     result, so Paseo renders mode buttons and routes switches to `session/set_mode`,
 *     which this transport answers itself.
 *  3. **Slash commands.** DSH never sends `available_commands_update` and hands `/text` to
 *     the model verbatim. The transport advertises this provider's own command inventory
 *     and intercepts the matching prompts.
 *
 * The client-facing session id stays stable across a re-created native session: Paseo's
 * adapter remembers the id from `session/new`, and every later frame is translated here.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";

import type { AcpStream, AcpStreamMessage } from "@getpaseo/plugin/server/acp";

import {
  COMMANDS,
  findCommand,
  commandInventory,
  currentModelLabel,
  parseCommandText,
  type AcpConfigOption,
  type CommandContext,
} from "./commands";
import {
  imageRouteExhausted,
  preferredImageRoute,
  rememberImageRoute,
  rememberImageRouteFailure,
  resolveImageRouteCandidate,
  routeLabel,
  sameRoute,
  type RouteCandidate,
} from "./image-route";
import { PERMISSION_MODES, defaultPermissionMode, findPermissionMode, type PermissionMode } from "./permission";
import { recordSessionAlias, resolveSessionAlias } from "./session-aliases";

interface WireMessage {
  jsonrpc?: "2.0";
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

const INTERNAL_ID_BASE = 1_000_000;
/**
 * DSH advertises an empty id for the "Provider default" reasoning effort (`""`), which
 * Paseo's provider schema rejects (`id` needs at least one character). The transport
 * renames it on the wire and translates it back on writes.
 */
const PROVIDER_DEFAULT_OPTION_VALUE = "provider-default";
const INTERNAL_TIMEOUT_MS = 45_000;
const TERM_GRACE_MS = 2_000;

function asStreamMessage(message: WireMessage): AcpStreamMessage {
  return message as unknown as AcpStreamMessage;
}

function textOfPrompt(params: Record<string, unknown> | undefined): string | null {
  const prompt = params?.prompt;
  if (!Array.isArray(prompt) || prompt.length !== 1) {
    return null;
  }
  const block = prompt[0] as { type?: string; text?: unknown };
  return block?.type === "text" && typeof block.text === "string" ? block.text : null;
}

/** Whether a prompt carries inline images; DSH admits those only on an image-capable route. */
function promptHasImage(params: Record<string, unknown> | undefined): boolean {
  const prompt = params?.prompt;
  return Array.isArray(prompt) && prompt.some((block) => (block as { type?: string } | null)?.type === "image");
}

/** The `initialize` answer's `promptCapabilities.image`, which decides Paseo's attachments. */
function advertisesImages(response: WireMessage): boolean {
  const capabilities = response.result?.agentCapabilities as
    | { promptCapabilities?: { image?: unknown } }
    | undefined;
  return capabilities?.promptCapabilities?.image === true;
}

/** DSH's refusal for an image prompt: unadvertised connection or a text-only live model. */
function isImageRejection(message: string): boolean {
  return (
    /does not declare image input/i.test(message) ||
    /inline image prompts were not advertised/i.test(message) ||
    /(resolved|verified) for image input/i.test(message)
  );
}

function sanitizeOptionValue(value: unknown): unknown {
  return value === "" ? PROVIDER_DEFAULT_OPTION_VALUE : value;
}

/** Renames DSH's empty "Provider default" select value so Paseo's non-empty id schema accepts it. */
function sanitizeConfigOptions(options: unknown): unknown {
  if (!Array.isArray(options)) {
    return options;
  }
  return options.map((option) => {
    if (option === null || typeof option !== "object") {
      return option;
    }
    const record = option as Record<string, unknown>;
    if (record.type === "boolean" || !Array.isArray(record.options)) {
      return { ...record, currentValue: sanitizeOptionValue(record.currentValue) };
    }
    return {
      ...record,
      currentValue: sanitizeOptionValue(record.currentValue),
      options: (record.options as unknown[]).map((candidate) => {
        if (candidate === null || typeof candidate !== "object") {
          return candidate;
        }
        const entry = candidate as Record<string, unknown>;
        if (Array.isArray(entry.options)) {
          return {
            ...entry,
            options: (entry.options as Array<Record<string, unknown>>).map((nested) => ({
              ...nested,
              value: sanitizeOptionValue(nested.value),
            })),
          };
        }
        return { ...entry, value: sanitizeOptionValue(entry.value) };
      }),
    };
  });
}

function dshBinary(): string {
  const configured = process.env.DSH_BIN?.trim();
  return configured && configured.length > 0 ? configured : "dsh";
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class DshTransport {
  private child: ChildProcessWithoutNullStreams | null = null;
  private lines: ReadlineInterface | null = null;
  private inbound: ReadableStreamDefaultController<AcpStreamMessage> | null = null;
  private mode: PermissionMode;
  /** The session id Paseo's adapter knows; stable across re-created native sessions. */
  private wireSessionId: string | null = null;
  /** The session id the current child actually serves. */
  private nativeSessionId: string | null = null;
  private sessionCwd: string | null = null;
  private mcpServers: unknown[] = [];
  private configOptions: AcpConfigOption[] = [];
  private usage = { used: 0, size: 0 };
  private busy = false;
  private turnCount = 0;
  private closed = false;
  /** Set when the child runs behind an image-route overlay (`dsh acp --patch <file>`). */
  private route: RouteCandidate | null = null;
  /** What the child's `initialize` answered about inline images; null before that answer. */
  private imageAdvertised: boolean | null = null;
  /** The overlay route is retried at most once per connection. */
  private imageUpgradeAttempted = false;
  /** Client prompt ids whose prompt carried image blocks. */
  private imagePromptIds = new Set<string | number>();
  /** The last overlay route that failed verification, reported by `/status` when images stay off. */
  private rejectedImageRoute: string | null = null;
  private internalId = INTERNAL_ID_BASE;
  private internalPending = new Map<number, (message: WireMessage) => void>();
  /** Client→agent requests we need the response of, keyed by request id. */
  private clientRequests = new Map<string | number, string>();
  /**
   * Session resume requests translating Paseo's `session/load` onto DSH's
   * `session/resume`: the wire id Paseo knows and the native id actually resumed.
   */
  private pendingSessionResumes = new Map<string | number, { wireId: string; nativeId: string }>();
  private readonly onNativeSessionChange?: (nativeSessionId: string) => void;
  private stderrTail = "";

  constructor(
    options: {
      /** Permission mode requested by Paseo for this session, used before the child starts. */
      initialMode?: string;
      /** Called when a permission rebind switches the native DSH session id. */
      onNativeSessionChange?: (nativeSessionId: string) => void;
    } = {},
  ) {
    this.mode = findPermissionMode(options.initialMode) ?? defaultPermissionMode();
    this.onNativeSessionChange = options.onNativeSessionChange;
  }

  /** The native DSH session id currently serving this connection, for persistence updates. */
  currentNativeSessionId(): string | null {
    return this.nativeSessionId;
  }

  stream(): AcpStream {
    const readable = new ReadableStream<AcpStreamMessage>({
      start: (controller) => {
        this.inbound = controller;
      },
      cancel: () => {
        void this.dispose();
      },
    });
    const writable = new WritableStream<AcpStreamMessage>({
      write: (message) => this.handleClientMessage(message as unknown as WireMessage),
      close: () => {
        void this.dispose();
      },
    });
    return { readable, writable };
  }

  private emit(message: WireMessage): void {
    if (this.closed) {
      return;
    }
    this.inbound?.enqueue(asStreamMessage(message));
  }

  private fail(error: unknown): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.inbound?.error(error instanceof Error ? error : new Error(String(error)));
  }

  // ── child lifecycle ────────────────────────────────────────────────────────

  private spawnChild(): void {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DSH_PERMISSION_MODE: this.mode.env,
    };
    const args = ["acp"];
    if (this.route !== null) {
      // The overlay re-points the `acp` row at a route that declares image input.
      args.push("--patch", this.route.patchPath);
    }
    const child = spawn(dshBinary(), args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      cwd: this.sessionCwd ?? process.cwd(),
    });
    this.child = child;
    child.on("error", (error) => {
      this.fail(new Error(`dsh acp failed to start: ${error.message}`));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = `${this.stderrTail}${chunk.toString()}`.slice(-8_192);
    });
    child.stdin.on("error", () => undefined);
    child.on("exit", (code, signal) => {
      for (const [, resolver] of this.internalPending) {
        resolver({ error: { code: -32000, message: `dsh acp exited (code=${code ?? "null"}, signal=${signal ?? "null"})` } });
      }
      this.internalPending.clear();
      if (this.child === child) {
        this.child = null;
        this.fail(new Error(`dsh acp exited (code=${code ?? "null"}, signal=${signal ?? "null"}). ${this.stderrTail.slice(-1_000)}`));
      }
    });
    const lines = createInterface({ input: child.stdout });
    this.lines = lines;
    lines.on("line", (line: string) => this.handleChildLine(line));
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    this.child = null;
    this.lines?.close();
    this.lines = null;
    if (!child || child.exitCode !== null) {
      return;
    }
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGTERM");
    const graceful = await Promise.race([exited.then(() => true), delay(TERM_GRACE_MS).then(() => false)]);
    if (!graceful) {
      child.kill("SIGKILL");
      await Promise.race([exited, delay(TERM_GRACE_MS)]);
    }
  }

  private async dispose(): Promise<void> {
    this.closed = true;
    await this.stopChild();
  }

  private handleChildLine(line: string): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }
    let message: WireMessage;
    try {
      message = JSON.parse(trimmed) as WireMessage;
    } catch {
      return;
    }
    this.handleChildMessage(message);
  }

  private handleChildMessage(message: WireMessage): void {
    const id = message.id;
    if (typeof id === "number" && id >= INTERNAL_ID_BASE) {
      const pending = this.internalPending.get(id);
      if (pending) {
        this.internalPending.delete(id);
        pending(message);
        return;
      }
    }
    if (message.result !== undefined || message.error !== undefined) {
      if (message.error !== undefined && id !== undefined && id !== null && this.imagePromptIds.has(id)) {
        this.imagePromptIds.delete(id);
        if (isImageRejection(message.error.message)) {
          // ACP advertises images once per connection, DSH checks the live model again per
          // prompt, so this is a model mismatch rather than a transport failure.
          this.clientRequests.delete(id);
          this.busy = false;
          this.emitImageRejectionNotice(message.error.message);
          this.replyResult(id, { stopReason: "end_turn" });
          return;
        }
        // Any other prompt error stays a real error and is forwarded unchanged below.
      }
      if (message.result !== undefined && id !== undefined && id !== null) {
        this.imagePromptIds.delete(id);
      }
      const method = id !== undefined && id !== null ? this.clientRequests.get(id) : undefined;
      if (method !== undefined && id !== undefined && id !== null) {
        this.clientRequests.delete(id);
        if (method === "session/new" || method === "session/resume" || method === "session/load") {
          this.adoptSession(method, message, id);
        } else if (method === "session/set_config_option") {
          this.readConfigOptions(message);
        } else if (method === "session/prompt") {
          this.busy = false;
        }
      }
      this.emit(message);
      return;
    }
    if (message.method === "session/update") {
      this.trackUpdate(message);
    }
    this.translateAgentFrame(message);
    // Agent→client requests (e.g. session/request_permission) and notifications pass through.
    this.emit(message);
  }

  private trackUpdate(message: WireMessage): void {
    const update = (message.params as { update?: Record<string, unknown> } | undefined)?.update;
    if (update?.sessionUpdate === "usage_update") {
      const used = Number(update.used ?? 0);
      const size = Number(update.size ?? 0);
      if (Number.isFinite(used) && Number.isFinite(size)) {
        this.usage = { used, size };
      }
    }
  }

  private readConfigOptions(message: WireMessage): void {
    const options = message.result?.configOptions;
    if (Array.isArray(options)) {
      const sanitized = sanitizeConfigOptions(options);
      message.result = { ...(message.result ?? {}), configOptions: sanitized };
      this.configOptions = sanitized as AcpConfigOption[];
    }
  }

  /** Records the live session and rewrites its state for the ACP adapter. */
  private adoptSession(method: string, message: WireMessage, requestId: string | number): void {
    const pendingResume = this.pendingSessionResumes.get(requestId);
    this.pendingSessionResumes.delete(requestId);
    if (message.error) {
      return;
    }
    const sessionId = typeof message.result?.sessionId === "string" ? message.result.sessionId : null;
    this.readConfigOptions(message);
    if (method === "session/new") {
      if (sessionId) {
        this.wireSessionId = sessionId;
        this.nativeSessionId = sessionId;
        this.turnCount = 0;
        this.usage = { used: 0, size: 0 };
      }
    } else {
      // Reopened sessions arrive as session/load or session/resume. DSH may answer with
      // only configOptions, so take the ids from the request that was sent.
      const wireId = pendingResume?.wireId ?? sessionId ?? this.wireSessionId;
      const nativeId = pendingResume?.nativeId ?? sessionId ?? wireId;
      if (wireId) {
        this.wireSessionId ??= wireId;
      }
      if (nativeId) {
        this.nativeSessionId = nativeId;
      }
      // A resumed session may already have turns. DSH's persisted policy wins, so refuse
      // any later mode switch instead of rebinding over the restored conversation.
      this.turnCount = Math.max(this.turnCount, 1);
      this.busy = false;
    }
    const result = message.result ?? {};
    // DSH has no modes; publish this provider's permission modes so Paseo renders buttons
    // and routes switches to session/set_mode (which this transport answers itself).
    message.result = {
      ...result,
      modes: {
        currentModeId: this.mode.id,
        availableModes: PERMISSION_MODES.map((mode) => ({
          id: mode.id,
          name: mode.label,
          description: mode.description,
        })),
      },
    };
    if (this.wireSessionId) {
      // Advertise the command inventory Paseo otherwise never sees from DSH.
      queueMicrotask(() => {
        this.emit({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: this.wireSessionId,
            update: { sessionUpdate: "available_commands_update", availableCommands: commandInventory() },
          },
        });
      });
    }
  }

  // ── session id translation ─────────────────────────────────────────────────

  private static sessionIdOf(message: WireMessage): string | undefined {
    const id = message.params?.sessionId;
    return typeof id === "string" ? id : undefined;
  }

  private translateClientFrame(message: WireMessage): void {
    const id = DshTransport.sessionIdOf(message);
    if (id === undefined || !message.params) {
      return;
    }
    if (this.wireSessionId !== null && id === this.wireSessionId && this.nativeSessionId !== null && this.nativeSessionId !== id) {
      message.params = { ...message.params, sessionId: this.nativeSessionId };
    }
  }

  private translateAgentFrame(message: WireMessage): void {
    const id = DshTransport.sessionIdOf(message);
    if (id === undefined || !message.params) {
      return;
    }
    if (this.nativeSessionId !== null && id === this.nativeSessionId && this.wireSessionId !== null && this.wireSessionId !== id) {
      message.params = { ...message.params, sessionId: this.wireSessionId };
    }
  }

  // ── client messages ────────────────────────────────────────────────────────

  private async handleClientMessage(message: WireMessage): Promise<void> {
    if (this.closed) {
      return;
    }
    const id = message.id;
    const method = message.method;

    if (method === undefined || id === undefined || id === null) {
      this.translateClientFrame(message);
      this.writeToChild(message);
      return;
    }

    switch (method) {
      case "initialize": {
        await this.handleInitialize(message);
        return;
      }
      case "session/new": {
        this.rememberSessionRequest(message);
        this.clientRequests.set(id, method);
        this.translateClientFrame(message);
        this.writeToChild(message);
        return;
      }
      case "session/resume":
      case "session/load": {
        this.rememberSessionRequest(message);
        const params = message.params ?? {};
        const requestedId = typeof params.sessionId === "string" ? params.sessionId : undefined;
        const resolvedId = requestedId ? resolveSessionAlias(requestedId) : undefined;
        if (method === "session/load") {
          // Paseo loads persisted sessions with ACP session/load; DSH implements
          // session/resume instead. Forward the same open as DSH's resume method.
          if (requestedId && resolvedId) {
            this.pendingSessionResumes.set(id, { wireId: requestedId, nativeId: resolvedId });
          }
          this.clientRequests.set(id, method);
          this.writeToChild({
            jsonrpc: "2.0",
            id,
            method: "session/resume",
            params: { ...params, ...(resolvedId ? { sessionId: resolvedId } : {}) },
          });
          return;
        }
        if (requestedId && resolvedId) {
          this.pendingSessionResumes.set(id, { wireId: requestedId, nativeId: resolvedId });
          message = { ...message, params: { ...params, sessionId: resolvedId } };
        }
        this.clientRequests.set(id, method);
        this.writeToChild(message);
        return;
      }
      case "session/set_mode": {
        await this.handleSetMode(message);
        return;
      }
      case "session/prompt": {
        const command = this.matchCommand(message);
        if (command) {
          await this.runCommand(message, command.name, command.args);
          return;
        }
        this.busy = true;
        this.turnCount += 1;
        if (promptHasImage(message.params)) {
          this.imagePromptIds.add(id);
        }
        this.clientRequests.set(id, method);
        this.translateClientFrame(message);
        this.writeToChild(message);
        return;
      }
      case "session/set_config_option": {
        this.translateConfigWrite(message);
        this.clientRequests.set(id, method);
        this.translateClientFrame(message);
        this.writeToChild(message);
        return;
      }
      default: {
        this.clientRequests.set(id, method);
        this.translateClientFrame(message);
        this.writeToChild(message);
      }
    }
  }

  private translateConfigWrite(message: WireMessage): void {
    const params = message.params;
    if (!params || typeof params.value !== "string" || params.value !== PROVIDER_DEFAULT_OPTION_VALUE) {
      return;
    }
    message.params = { ...params, value: "" };
  }

  private rememberSessionRequest(message: WireMessage): void {
    const params = message.params ?? {};
    if (typeof params.cwd === "string" && params.cwd.length > 0) {
      this.sessionCwd = params.cwd;
    }
    if (Array.isArray(params.mcpServers)) {
      this.mcpServers = params.mcpServers;
    }
    const requested = typeof params.sessionId === "string" ? params.sessionId : undefined;
    if (requested) {
      // A reopen names the id Paseo knows; keep it as the wire id.
      this.wireSessionId ??= requested;
    }
  }

  private writeToChild(message: WireMessage): void {
    this.ensureChild();
    this.child?.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private ensureChild(): void {
    if (!this.child) {
      // First client message: bring the process up before forwarding.
      this.spawnChild();
    }
  }

  private matchCommand(message: WireMessage): { name: string; args: string } | null {
    const text = textOfPrompt(message.params);
    if (text === null) {
      return null;
    }
    const parsed = parseCommandText(text);
    if (!parsed || !findCommand(parsed.name)) {
      return null;
    }
    return parsed;
  }

  // ── image capability ───────────────────────────────────────────────────────

  /**
   * ACP settles image support once, at `initialize`, from the profile's ACP route; Paseo's
   * adapter turns that answer into its `prompt.image` capability, and the composer shows
   * attachments only with it. Answering the client from a child whose route cannot carry
   * images would leave the provider text-only for the whole connection, so the request is
   * retried against the route this deployment means to run before the client hears back.
   */
  private async handleInitialize(message: WireMessage): Promise<void> {
    const id = message.id as string | number;
    const params = message.params ?? {};
    if (this.route === null) {
      // A previous connection proved this overlay route; start there instead of paying for
      // the retry on every agent.
      const proven = preferredImageRoute();
      if (proven !== null) {
        this.route = proven;
      }
    }
    this.ensureChild();
    let response = await this.internalRequest("initialize", params);
    if (this.closed) {
      return;
    }
    if (!advertisesImages(response) && !this.imageUpgradeAttempted) {
      this.imageUpgradeAttempted = true;
      const candidate = await resolveImageRouteCandidate();
      if (this.closed) {
        return;
      }
      if (this.route !== null) {
        // This connection started on the overlay a previous connection proved, and it no
        // longer advertises images: forget that route and go back to the profile's own.
        const stale = this.route;
        rememberImageRouteFailure(stale);
        this.rejectedImageRoute = routeLabel(stale);
        const alternative =
          candidate !== null && !sameRoute(candidate, stale) && !imageRouteExhausted(candidate) ? candidate : null;
        response =
          alternative === null
            ? await this.reinitializeOnProfile(params, response)
            : await this.tryCandidateOrProfile(alternative, params, response);
        if (this.closed) {
          return;
        }
      } else if (candidate !== null && !imageRouteExhausted(candidate)) {
        response = await this.tryCandidateOrProfile(candidate, params, response);
        if (this.closed) {
          return;
        }
      }
    }
    if (this.closed) {
      return;
    }
    this.publishInitialize(id, response);
  }

  /**
   * Tries the candidate inside a child started with its overlay. The candidate is kept only
   * when `initialize` really reports image support; otherwise the profile's own route is
   * restored, so a route that cannot help never silently becomes the default model.
   */
  private async tryCandidateOrProfile(
    candidate: RouteCandidate,
    params: Record<string, unknown>,
    original: WireMessage,
  ): Promise<WireMessage> {
    try {
      await this.stopChild();
      this.route = candidate;
      this.spawnChild();
      const upgraded = await this.internalRequest("initialize", params);
      if (this.closed) {
        await this.stopChild();
        return upgraded;
      }
      if (!upgraded.error && advertisesImages(upgraded)) {
        rememberImageRoute(candidate);
        this.rejectedImageRoute = null;
        return upgraded;
      }
      if (!upgraded.error) {
        // The candidate initialized fine but still has no image support; later connections
        // skip it for the cooldown window instead of restarting twice for nothing.
        rememberImageRouteFailure(candidate);
        this.rejectedImageRoute = routeLabel(candidate);
      }
    } catch {
      // Fall through to the profile route below.
    }
    return this.reinitializeOnProfile(params, original);
  }

  /** Restarts the child on the profile's route after a candidate could not carry images. */
  private async reinitializeOnProfile(
    params: Record<string, unknown>,
    original: WireMessage,
  ): Promise<WireMessage> {
    this.route = null;
    try {
      await this.stopChild();
      this.spawnChild();
      const restored = await this.internalRequest("initialize", params);
      if (this.closed) {
        await this.stopChild();
        return restored;
      }
      return restored.error ? original : restored;
    } catch {
      return original;
    }
  }

  private publishInitialize(id: string | number, response: WireMessage): void {
    if (response.error) {
      this.imageAdvertised = false;
      this.emit({ jsonrpc: "2.0", id, error: response.error });
      return;
    }
    this.imageAdvertised = advertisesImages(response);
    const result = { ...(response.result ?? {}) };
    const agentCapabilities = result.agentCapabilities;
    const capabilities =
      agentCapabilities !== null && typeof agentCapabilities === "object" && !Array.isArray(agentCapabilities)
        ? (agentCapabilities as Record<string, unknown>)
        : undefined;
    const sessionCapabilities = capabilities?.sessionCapabilities;
    const supportsResume =
      sessionCapabilities !== null &&
      typeof sessionCapabilities === "object" &&
      !Array.isArray(sessionCapabilities) &&
      (sessionCapabilities as Record<string, unknown>).resume !== undefined &&
      (sessionCapabilities as Record<string, unknown>).resume !== null;
    if (supportsResume && capabilities !== undefined) {
      // Paseo's ACP adapter keys session.persistence off loadSession. DSH resumes
      // persisted sessions through session/resume, which the transport maps session/load
      // onto, so advertise loadSession only when the child really offers resume.
      result.agentCapabilities = { ...capabilities, loadSession: true };
    }
    this.emit({ jsonrpc: "2.0", id, result });
  }

  /**
   * Replaces DSH's per-prompt image refusal with an explanation: the connection advertised
   * images, the selected model does not, and `/model` is the way back.
   */
  private emitImageRejectionNotice(detail: string): void {
    const model = currentModelLabel(this.configOptions);
    this.emitAgentMessage(
      `这一轮的图片没有送进模型（当前 model：**${model}**）：\`${detail}\`。\n\n` +
        "ACP 只在 `initialize` 时按 ACP 路由声明一次图片能力，DSH 在每次 prompt 时还会再核对当前 model 的 inputModalities；" +
        "切到没有声明 image 输入的 model 之后，这个会话就不能再收图。\n\n" +
        "用 `/model` 换回声明了图片输入的 model，或者新建一个 agent。",
    );
  }

  // ── permission modes ───────────────────────────────────────────────────────

  private async handleSetMode(message: WireMessage): Promise<void> {
    const id = message.id as string | number;
    const modeId = (message.params?.modeId ?? "") as string;
    const target = findPermissionMode(modeId);
    if (!target) {
      this.replyError(id, -32602, `unknown permission mode: ${modeId}`);
      return;
    }
    try {
      await this.switchMode(target);
      this.replyResult(id, {});
    } catch (error) {
      this.replyError(id, -32000, error instanceof Error ? error.message : String(error));
    }
  }

  private async switchMode(target: PermissionMode): Promise<void> {
    if (target.id === this.mode.id) {
      return;
    }
    if (this.busy) {
      throw new Error("先结束或停止当前这一轮，再切换 permission 模式");
    }
    if (!this.wireSessionId) {
      throw new Error("会话尚未建立，无法切换 permission 模式");
    }
    if (this.turnCount > 0) {
      throw new Error(
        "DSH 在会话创建时就把 sandbox/approval 策略写进了会话日志，ACP 没有修改它的方法，恢复会话也会还原旧策略；" +
          "所以权限模式只对新建会话生效。要换模式，请在 Paseo 里新建一个 agent 并选好模式（本会话保持原策略）。",
      );
    }
    const previous = this.mode;
    this.mode = target;
    try {
      await this.rebind();
      this.emitModeUpdate();
      this.emitConfigUpdate();
    } catch (error) {
      this.mode = previous;
      try {
        await this.rebind();
      } catch (restoreError) {
        this.fail(
          new Error(
            `permission 模式切换失败且回滚失败: ${String((error as Error)?.message ?? error)} / ${String((restoreError as Error)?.message ?? restoreError)}`,
          ),
        );
      }
      throw error;
    }
  }

  /** Re-creates the native session inside a child spawned with the current permission env. */
  private async rebind(): Promise<void> {
    const cwd = this.sessionCwd ?? process.cwd();
    const mcpServers = this.mcpServers;
    const selection = this.currentSelection();
    await this.stopChild();
    this.spawnChild();
    const initialize = await this.internalRequest("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    });
    if (initialize.error) {
      throw new Error(`dsh acp initialize 失败: ${initialize.error.message}`);
    }
    const created = await this.internalRequest("session/new", { cwd, mcpServers });
    if (created.error) {
      throw new Error(`dsh acp session/new 失败: ${created.error.message}`);
    }
    const nativeId = created.result?.sessionId;
    if (typeof nativeId !== "string") {
      throw new Error("dsh acp session/new 没有返回 sessionId");
    }
    this.nativeSessionId = nativeId;
    if (this.wireSessionId && this.wireSessionId !== nativeId) {
      recordSessionAlias(this.wireSessionId, nativeId);
    }
    this.onNativeSessionChange?.(nativeId);
    this.readConfigOptions(created);
    for (const [configId, value] of selection) {
      const applied = await this.internalRequest("session/set_config_option", {
        sessionId: nativeId,
        configId,
        value,
      });
      if (!applied.error) {
        this.readConfigOptions(applied);
      }
    }
    this.turnCount = 0;
    this.usage = { used: 0, size: 0 };
  }

  /** The model and effort the live session runs with, reapplied to a re-created session. */
  private currentSelection(): Array<[string, string]> {
    const selection: Array<[string, string]> = [];
    for (const category of ["model", "thought_level"]) {
      const option = this.configOptions.find((candidate) => candidate.category === category);
      if (option && typeof option.currentValue === "string" && option.currentValue.length > 0) {
        selection.push([option.id, option.currentValue]);
      }
    }
    return selection;
  }

  // ── commands ───────────────────────────────────────────────────────────────

  private commandContext(): CommandContext {
    return {
      permissionModeId: () => this.mode.id,
      switchPermission: async (value: string) => {
        const target = findPermissionMode(value);
        if (!target) {
          throw new Error(`未知 permission: ${value}（可选 ${PERMISSION_MODES.map((mode) => mode.id).join(" / ")}）`);
        }
        await this.switchMode(target);
      },
      configOptions: () => this.configOptions,
      setConfigOption: async (configId: string, value: string) => {
        const response = await this.internalRequest("session/set_config_option", {
          sessionId: this.nativeSessionId,
          configId,
          value,
        });
        if (response.error) {
          throw new Error(response.error.message);
        }
        this.readConfigOptions(response);
        this.emitConfigUpdate();
      },
      imageSupport: () => ({
        advertised: this.imageAdvertised,
        route: this.route === null ? null : routeLabel(this.route),
        source: this.route?.source ?? null,
        attempted: this.rejectedImageRoute,
      }),
      sessionInfo: () => ({ sessionId: this.wireSessionId, cwd: this.sessionCwd, usage: this.usage }),
    };
  }

  private async runCommand(message: WireMessage, name: string, args: string): Promise<void> {
    const id = message.id as string | number;
    const command = findCommand(name) ?? COMMANDS[0];
    try {
      const text = await command.run(args, this.commandContext());
      this.emitAgentMessage(text);
    } catch (error) {
      this.emitAgentMessage(`/${command.name} 失败: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.replyResult(id, { stopReason: "end_turn" });
  }

  /** Publishes the active permission mode so Paseo's stored agent config follows the rebind. */
  private emitModeUpdate(): void {
    if (!this.wireSessionId) {
      return;
    }
    this.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: this.wireSessionId,
        update: { sessionUpdate: "current_mode_update", currentModeId: this.mode.id },
      },
    });
  }

  /** Publishes the live config options so Paseo's stored agent config follows internal writes. */
  private emitConfigUpdate(): void {
    if (!this.wireSessionId || this.configOptions.length === 0) {
      return;
    }
    this.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: this.wireSessionId,
        update: { sessionUpdate: "config_option_update", configOptions: this.configOptions },
      },
    });
  }

  private emitAgentMessage(text: string): void {
    if (!this.wireSessionId) {
      return;
    }
    this.emit({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: this.wireSessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
  }

  // ── json-rpc helpers ───────────────────────────────────────────────────────

  private replyResult(id: string | number, result: Record<string, unknown>): void {
    this.emit({ jsonrpc: "2.0", id, result });
  }

  private replyError(id: string | number, code: number, message: string): void {
    this.emit({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private internalRequest(method: string, params: Record<string, unknown>): Promise<WireMessage> {
    const id = this.internalId + 1;
    this.internalId = id;
    return new Promise<WireMessage>((resolve) => {
      const timer = setTimeout(() => {
        this.internalPending.delete(id);
        resolve({ error: { code: -32000, message: `${method} timed out` } });
      }, INTERNAL_TIMEOUT_MS);
      timer.unref?.();
      this.internalPending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      const child = this.child;
      if (!child) {
        clearTimeout(timer);
        this.internalPending.delete(id);
        resolve({ error: { code: -32000, message: `${method} failed: dsh acp is not running` } });
        return;
      }
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }
}

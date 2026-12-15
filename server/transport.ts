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
  parseCommandText,
  type AcpConfigOption,
  type CommandContext,
} from "./commands";
import { PERMISSION_MODES, defaultPermissionMode, findPermissionMode, type PermissionMode } from "./permission";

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
  private mode: PermissionMode = defaultPermissionMode();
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
  private internalId = INTERNAL_ID_BASE;
  private internalPending = new Map<number, (message: WireMessage) => void>();
  /** Client→agent requests we need the response of, keyed by request id. */
  private clientRequests = new Map<string | number, string>();
  private stderrTail = "";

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
    const child = spawn(dshBinary(), ["acp"], {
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
      const method = id !== undefined && id !== null ? this.clientRequests.get(id) : undefined;
      if (method !== undefined && id !== undefined && id !== null) {
        this.clientRequests.delete(id);
        if (method === "session/new" || method === "session/resume" || method === "session/load") {
          this.adoptSession(method, message);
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
  private adoptSession(method: string, message: WireMessage): void {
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
    } else if (sessionId && this.nativeSessionId === null) {
      // Reopened sessions arrive as session/load or session/resume; the id is already stable.
      this.nativeSessionId = sessionId;
      this.wireSessionId ??= sessionId;
    }
    if (method === "session/resume" || method === "session/load") {
      return;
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
        this.clientRequests.set(id, method);
        this.translateClientFrame(message);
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
    if (!this.child) {
      // First client message: bring the process up before forwarding.
      this.spawnChild();
    }
    this.child?.stdin.write(`${JSON.stringify(message)}\n`);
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

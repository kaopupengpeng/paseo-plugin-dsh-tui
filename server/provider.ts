/**
 * Provider registration: `dsh acp` behind Paseo's ACP connector, with dsh-tui style
 * permission modes (process restart + session resume) and this provider's slash commands.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { runAcpProvider, type AcpConnector, type AcpTransformer } from "@getpaseo/plugin/server/acp";
import type {
  ProviderCatalog,
  ProviderConnection,
  ProviderEvent,
  ProviderRegistration,
  ProviderStatus,
} from "@getpaseo/plugin/server/provider";

import { DshTransport } from "./transport";

const execFileAsync = promisify(execFile);

interface SessionOpenHint {
  sessionId: string;
  mode?: string;
  transport: DshTransport | null;
  opened: boolean;
}

function dshBinary(): string {
  const configured = process.env.DSH_BIN?.trim();
  return configured && configured.length > 0 ? configured : "dsh";
}

async function dshVersion(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(dshBinary(), ["--version"], { timeout: 30_000 });
    const version = stdout.trim();
    return version.length > 0 ? version : null;
  } catch {
    return null;
  }
}

function providerFamily(modelId: string): string | null {
  try {
    const tuple: unknown = JSON.parse(modelId);
    return Array.isArray(tuple) && typeof tuple[0] === "string" ? tuple[0] : null;
  } catch {
    return null;
  }
}

/**
 * The shipped `acp` profile pins one `deepseek-official` row, while a deployment gateway
 * (`magpie` here) usually exposes the model family a person actually uses. Prefer the
 * family that owns the catalog instead of the pinned single-model fallback; an explicit
 * `DSH_ACP_DEFAULT_MODEL` always wins.
 */
function preferredDefaultModel(catalog: ProviderCatalog): string | undefined {
  const configured = process.env.DSH_ACP_DEFAULT_MODEL?.trim();
  if (configured && catalog.models.some((model) => model.id === configured)) {
    return configured;
  }
  const families = new Map<string, number>();
  for (const model of catalog.models) {
    const family = providerFamily(model.id);
    if (family !== null) {
      families.set(family, (families.get(family) ?? 0) + 1);
    }
  }
  if (families.size <= 1) {
    return catalog.defaultModel;
  }
  const dominant = [...families.entries()].sort((left, right) => right[1] - left[1])[0]?.[0];
  const current = catalog.defaultModel;
  if (!dominant || (current && providerFamily(current) === dominant)) {
    return current;
  }
  return catalog.models.find((model) => providerFamily(model.id) === dominant)?.id ?? current;
}

const transformers: AcpTransformer[] = [
  {
    discover(catalog) {
      const defaultModel = preferredDefaultModel(catalog);
      if (!defaultModel || defaultModel === catalog.defaultModel) {
        return catalog;
      }
      return { ...catalog, defaultModel };
    },
  },
];

export const PROVIDER_ID = "dsh-tui";
export const PROVIDER_LABEL = "DSH (dsh-tui)";

async function probe(): Promise<ProviderStatus> {
  const version = await dshVersion();
  if (version === null) {
    return {
      available: false,
      diagnostic: `找不到可用的 dsh（${dshBinary()}）。安装 @deepseek-ai/dsh 后重试，或用 DSH_BIN 指向可执行文件。`,
    };
  }
  return { available: true, diagnostic: `${dshBinary()} ${version}` };
}

export function createDshProvider(): ProviderRegistration {
  const buildAcpProvider = (connector: AcpConnector) =>
    runAcpProvider({
      id: PROVIDER_ID,
      label: PROVIDER_LABEL,
      description:
        "DeepSeek Harness (dsh acp) with dsh-tui permission modes: read-only / workspace-write / full access, /permission, /effort, /model, /status, /cost, /compact, /clear and /help in the composer, and inline images when the ACP route declares them.",
      icon: "assets/icon.svg",
      // The model list comes from the mutable `acp` profile (magpie and other DSH
      // integrations rewrite its model ids). A connector-backed ACP provider has no
      // executable for Paseo's on-demand cache fingerprint, so an on-demand cache would
      // outlive profile changes and leave stale model options in the picker.
      catalogRefresh: "background",
      acpOptions: {
        // The first connection may restart `dsh acp` once to verify an image-capable route
        // before answering `initialize`; Paseo's 10s default is tight for two cold starts.
        startupTimeoutMs: 30_000,
        // This transport publishes the command inventory itself; wait for it so the first
        // command palette render already has the list.
        waitForInitialCommands: true,
        initialCommandsTimeoutMs: 2_000,
        // dsh settles a cancelled turn quickly, but a SIGTERM restart needs a little room.
        interruptGraceMs: 10_000,
        interruptKillGraceMs: 2_000,
      },
      transformers,
      connector,
    });
  const base = buildAcpProvider(() => new DshTransport().stream());

  const connect: ProviderRegistration["connect"] = async (request) => {
    const hints = new AsyncLocalStorage<SessionOpenHint>();
    const listeners = new Set<(event: ProviderEvent) => void>();
    const hintsBySession = new Map<string, SessionOpenHint>();

    const registration = buildAcpProvider(() => {
      const hint = hints.getStore();
      const transport = new DshTransport({
        initialMode: hint?.mode,
        onNativeSessionChange: (nativeSessionId) => {
          if (!hint || hint.opened !== true || hint.transport !== transport) {
            return;
          }
          const persistence = { version: 1, data: { sessionId: nativeSessionId } };
          for (const listener of [...listeners]) {
            listener({ type: "session.persistence", sessionId: hint.sessionId, persistence });
          }
        },
      });
      if (hint) {
        hint.transport = transport;
      }
      return transport.stream();
    });
    const connection = await registration.connect(request);
    const unsubscribe = connection.onEvent((event) => {
      let next = event;
      if (event.type === "session.opened") {
        const hint = hintsBySession.get(event.sessionId);
        if (hint) {
          hint.opened = true;
          const nativeId = hint.transport?.currentNativeSessionId() ?? null;
          const data = event.persistence?.data;
          if (
            nativeId !== null &&
            event.persistence !== undefined &&
            data !== null &&
            typeof data === "object" &&
            !Array.isArray(data) &&
            typeof (data as Record<string, unknown>).sessionId === "string" &&
            (data as Record<string, unknown>).sessionId !== nativeId
          ) {
            next = {
              ...event,
              persistence: {
                version: event.persistence.version,
                data: { ...(data as Record<string, unknown>), sessionId: nativeId },
              },
            };
          }
        }
      }
      for (const listener of [...listeners]) {
        listener(next);
      }
    });
    const wrapped: ProviderConnection = {
      version: connection.version,
      capabilities: connection.capabilities,
      send: (input) => {
        if (input.type === "session.open") {
          const hint: SessionOpenHint = {
            sessionId: input.sessionId,
            mode: input.config.mode,
            transport: null,
            opened: false,
          };
          hintsBySession.set(input.sessionId, hint);
          return hints.run(hint, () => connection.send(input));
        }
        return connection.send(input);
      },
      onEvent: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      async close() {
        unsubscribe();
        listeners.clear();
        hintsBySession.clear();
        await connection.close();
      },
    };
    return wrapped;
  };

  return {
    ...base,
    connect,
    // No `command` on the registration: the transport owns the child process and needs to
    // restart it per permission mode, which a fixed launch command cannot express.
    status: probe,
    docsUrl: "https://github.com/deepseek-ai/deepseek-harness",
    installation: {
      installUrl: "https://www.npmjs.com/package/@deepseek-ai/dsh",
      updateUrl: "https://www.npmjs.com/package/@deepseek-ai/dsh",
      inspect: async () => {
        const version = await dshVersion();
        return version === null ? { status: "not_installed" } : { status: "installed", version };
      },
      checkForUpdates: async () => ({
        status: "unknown",
        message: "dsh 由 DSH 安装器（npm/launcher）管理，请在终端执行 dsh update。",
      }),
    },
  };
}

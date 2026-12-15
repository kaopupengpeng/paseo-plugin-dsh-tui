/**
 * Permission presets exposed as Paseo mode buttons.
 *
 * DeepSeek Harness resolves its sandbox mode and approval policy once, at profile
 * composition time, from `DSH_PERMISSION_MODE`. ACP carries no method, config option,
 * or `_meta` key that changes either one mid-session, so the only faithful way to
 * switch them is to restart the `dsh acp` process with the new value and resume the
 * same native session (`session/resume` restores the log without replaying updates).
 */
export interface PermissionMode {
  /** Paseo mode id, also the value accepted by `/permission`. */
  id: string;
  label: string;
  description: string;
  /** Value handed to the child as `DSH_PERMISSION_MODE`. */
  env: string;
}

export const PERMISSION_MODES: readonly PermissionMode[] = [
  {
    id: "read-only",
    label: "Read only",
    description: "Reads inside the workspace; writes and shell side effects are sandboxed out",
    env: "read-only",
  },
  {
    id: "workspace-write",
    label: "Workspace write",
    description: "Reads and writes inside the session workspace, with approvals for escalation",
    env: "workspace-write",
  },
  {
    id: "danger-full-access",
    label: "Full access",
    description: "No filesystem sandbox and no approval prompts (use with caution)",
    env: "danger-full-access",
  },
];

export const DEFAULT_PERMISSION_MODE_ID = "workspace-write";

export function findPermissionMode(id: string | null | undefined): PermissionMode | undefined {
  if (!id) {
    return undefined;
  }
  const normalized = id.trim().toLowerCase();
  if (PERMISSION_MODES.some((mode) => mode.id === normalized)) {
    return PERMISSION_MODES.find((mode) => mode.id === normalized);
  }
  // Accept friendly aliases a dsh-tui user may type.
  const alias: Record<string, string> = {
    readonly: "read-only",
    read: "read-only",
    ro: "read-only",
    write: "workspace-write",
    workspace: "workspace-write",
    default: "workspace-write",
    full: "danger-full-access",
    yolo: "danger-full-access",
    "full-access": "danger-full-access",
  };
  const mapped = alias[normalized];
  return mapped === undefined
    ? undefined
    : PERMISSION_MODES.find((mode) => mode.id === mapped) ?? undefined;
}

export function defaultPermissionMode(): PermissionMode {
  const pinned = findPermissionMode(process.env.DSH_PERMISSION_MODE);
  return pinned ?? PERMISSION_MODES.find((mode) => mode.id === DEFAULT_PERMISSION_MODE_ID) ?? PERMISSION_MODES[0];
}

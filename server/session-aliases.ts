/**
 * Maps the stable ACP session id Paseo knows to the DSH native session id that actually
 * holds the conversation.
 *
 * Changing the permission mode before the first turn re-creates the native DSH session
 * (DSH bakes sandbox/approval into the session log). Paseo's ACP adapter keeps using the
 * original id for frames and for its persisted handle, so without this map a later resume
 * would reopen the discarded empty session instead of the real one.
 *
 * The map lives under Paseo's plugin data directory so it survives daemon restarts.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

type AliasMap = Record<string, string>;

let cache: AliasMap | null = null;

function aliasFile(): string {
  const paseoHome = process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo");
  return join(paseoHome, "plugin-data", "paseo-dsh-tui", "session-aliases.json");
}

function load(): AliasMap {
  if (cache !== null) {
    return cache;
  }
  try {
    const path = aliasFile();
    if (!existsSync(path)) {
      cache = {};
      return cache;
    }
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      const entries: AliasMap = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string" && value.length > 0) {
          entries[key] = value;
        }
      }
      cache = entries;
      return cache;
    }
  } catch {
    // A corrupt map must not keep sessions from opening; rebuild it on the next write.
  }
  cache = {};
  return cache;
}

function persist(map: AliasMap): void {
  const path = aliasFile();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.tmp-${process.pid}`;
  writeFileSync(temporary, `${JSON.stringify(map, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

/** Resolve an ACP wire session id to the live DSH native session id, following chains. */
export function resolveSessionAlias(sessionId: string): string {
  const map = load();
  let current = sessionId;
  const seen = new Set<string>([current]);
  for (;;) {
    const next = map[current];
    if (typeof next !== "string" || next.length === 0 || seen.has(next)) {
      return current;
    }
    seen.add(next);
    current = next;
  }
}

/** Record that `wireId` now refers to a re-created native session `nativeId`. */
export function recordSessionAlias(wireId: string, nativeId: string): void {
  if (!wireId || !nativeId || wireId === nativeId) {
    return;
  }
  const map = load();
  // Point everything that aliased to the old native session at the new one as well.
  for (const [from, to] of Object.entries(map)) {
    if (to === wireId) {
      map[from] = nativeId;
    }
  }
  map[wireId] = nativeId;
  try {
    persist(map);
  } catch {
    // Keep the in-memory alias even if disk persistence fails; the live session still works.
  }
}

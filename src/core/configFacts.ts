import type { ReplSetConfigFacts, ServerStatus, StartupOptions } from "./types.js";

/**
 * Normalizers shared by the direct / getMongoData / FTDC collectors so every
 * source produces the same config shapes for the risk evaluators.
 */

/** getCmdLineOpts output (or its `.parsed`) → StartupOptions. */
export function normalizeStartupOptions(cmdLine: any): StartupOptions | undefined {
  const p = cmdLine?.parsed ?? cmdLine;
  if (!p || typeof p !== "object") return undefined;
  const tls = p.net?.tls ?? p.net?.ssl ?? {};
  const proto = tls.disabledProtocols;
  const out: StartupOptions = {
    tlsMode: str(tls.mode),
    tlsDisabledProtocols:
      typeof proto === "string" ? proto.split(",").map((s: string) => s.trim()).filter(Boolean) : undefined,
    tlsAllowConnectionsWithoutCertificates: bool(
      tls.allowConnectionsWithoutCertificates ?? tls.weakCertificateValidation,
    ),
    auditLogEnabled: p.auditLog ? Boolean(p.auditLog.destination) : false,
    auditLogDestination: str(p.auditLog?.destination),
    logDestination: str(p.systemLog?.destination),
    logRotate: str(p.systemLog?.logRotate),
    logAppend: bool(p.systemLog?.logAppend),
    journalEnabled: bool(p.storage?.journal?.enabled),
    encryptionEnabled: bool(p.security?.enableEncryption),
    enableMajorityReadConcern: bool(p.replication?.enableMajorityReadConcern),
    clusterRole: str(p.sharding?.clusterRole),
    replSetName: str(p.replication?.replSetName ?? p.replication?.replSet),
  };
  return out;
}

/** replSetGetConfig output (or `{config}` wrapper) → ReplSetConfigFacts. */
export function normalizeReplSetConfig(raw: any): ReplSetConfigFacts | undefined {
  const c = raw?.config ?? raw;
  if (!c || typeof c !== "object" || !Array.isArray(c.members)) return undefined;
  const s = c.settings ?? {};
  const memberTags: Record<string, Record<string, string>> = {};
  for (const m of c.members) {
    if (m && typeof m.host === "string" && m.tags && typeof m.tags === "object" && Object.keys(m.tags).length) {
      memberTags[m.host] = m.tags;
    }
  }
  return {
    protocolVersion: num(c.protocolVersion),
    writeConcernMajorityJournalDefault: bool(c.writeConcernMajorityJournalDefault),
    settings: {
      chainingAllowed: bool(s.chainingAllowed),
      heartbeatIntervalMillis: num(s.heartbeatIntervalMillis),
      heartbeatTimeoutSecs: num(s.heartbeatTimeoutSecs),
      electionTimeoutMillis: num(s.electionTimeoutMillis),
      catchUpTimeoutMillis: num(s.catchUpTimeoutMillis),
      catchUpTakeoverDelayMillis: num(s.catchUpTakeoverDelayMillis),
      getLastErrorDefaults: obj(s.getLastErrorDefaults),
      getLastErrorModes: obj(s.getLastErrorModes),
    },
    memberTags: Object.keys(memberTags).length ? memberTags : undefined,
  };
}

/** serverStatus.defaultRWConcern / getDefaultRWConcern → default write concern. */
export function normalizeDefaultWriteConcern(raw: any): ServerStatus["defaultWriteConcern"] {
  const wc = raw?.defaultWriteConcern;
  if (!wc || typeof wc !== "object") return undefined;
  return {
    w: typeof wc.w === "string" || typeof wc.w === "number" ? wc.w : undefined,
    j: bool(wc.j),
    source: str(raw.defaultWriteConcernSource),
  };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}
function bool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}
function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

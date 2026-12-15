import type { CollectedFacts, ReplMember } from "./types.js";

/**
 * A render-ready view of a deployment's topology, derived purely from scan
 * facts. Nodes are grouped (one replica set / shard / config RS / router tier)
 * and carry their role + health so the dashboard can draw a diagram without
 * knowing which collector produced the facts.
 */
export type NodeRole =
  | "PRIMARY"
  | "SECONDARY"
  | "ARBITER"
  | "HIDDEN"
  | "MONGOS"
  | "STANDALONE"
  | "OTHER";

export interface TopologyNode {
  host: string;
  role: NodeRole;
  /** Raw state string (e.g. RECOVERING, STARTUP2, (not reachable/healthy)). */
  state?: string;
  healthy: boolean;
  /** Replication lag behind the primary, seconds (secondaries only). */
  lagSec?: number;
  pingMs?: number;
  votes?: number;
  priority?: number;
  version?: string;
  /** The node the scan was connected to. */
  self?: boolean;
}

export interface TopologyGroup {
  id: string;
  kind: "replicaSet" | "shard" | "configServer" | "routers" | "standalone";
  label: string;
  nodes: TopologyNode[];
  /** Group-level notes (e.g. "draining", "no primary", "even number of voters"). */
  notes: string[];
}

export interface TopologyGraph {
  type: CollectedFacts["topology"]["type"];
  mongoVersion: string;
  groups: TopologyGroup[];
  /** Where the layout came from, for transparency. */
  basis: "replSetStatus" | "sharding" | "atlasProcesses" | "single" | "none";
  /** True when only part of the cluster is known (e.g. shard members not probed). */
  partial: boolean;
}

export function buildTopologyGraph(facts: CollectedFacts): TopologyGraph {
  const base = {
    type: facts.topology.type,
    mongoVersion: facts.topology.mongoVersion,
  };

  if (facts.sharding && facts.sharding.shards.length > 0) {
    return { ...base, ...fromSharding(facts), basis: "sharding" };
  }
  if (facts.replSetStatus && facts.replSetStatus.members.length > 0) {
    return { ...base, groups: [fromReplSet(facts)], basis: "replSetStatus", partial: false };
  }
  if (facts.atlas && facts.atlas.processes.length > 0) {
    return { ...base, groups: fromAtlas(facts), basis: "atlasProcesses", partial: false };
  }
  const host = facts.serverStatus?.host ?? facts.hostInfo?.hostname ?? facts.log?.hostname;
  if (host) {
    const role: NodeRole = facts.serverStatus?.processName === "mongos" ? "MONGOS" : "STANDALONE";
    return {
      ...base,
      groups: [
        {
          id: "standalone",
          kind: role === "MONGOS" ? "routers" : "standalone",
          label: role === "MONGOS" ? "mongos" : "Standalone",
          nodes: [{ host, role, healthy: true, version: facts.serverStatus?.version, self: true }],
          notes: [],
        },
      ],
      basis: "single",
      partial: role === "MONGOS",
    };
  }
  return { ...base, groups: [], basis: "none", partial: true };
}

// --- builders ----------------------------------------------------------------

function fromReplSet(facts: CollectedFacts): TopologyGroup {
  const rs = facts.replSetStatus!;
  const primary = rs.members.find((m) => m.state === 1);
  const nodes = rs.members.map((m) => memberNode(m, primary));
  return {
    id: `rs:${rs.set}`,
    kind: "replicaSet",
    label: `Replica set "${rs.set}"`,
    nodes,
    notes: replSetNotes(rs.members),
  };
}

function memberNode(m: ReplMember, primary: ReplMember | undefined): TopologyNode {
  let role: NodeRole;
  if (m.arbiterOnly || m.state === 7) role = "ARBITER";
  else if (m.state === 1) role = "PRIMARY";
  else if (m.hidden) role = "HIDDEN";
  else if (m.state === 2) role = "SECONDARY";
  else role = "OTHER";

  let lagSec: number | undefined;
  if (primary?.optimeDate && m.optimeDate && m.state !== 1 && role !== "ARBITER") {
    // Dates may be strings when the scan was loaded from a JSON store.
    lagSec = Math.max(0, Math.round((new Date(primary.optimeDate).valueOf() - new Date(m.optimeDate).valueOf()) / 1000));
    if (!Number.isFinite(lagSec)) lagSec = undefined;
  }
  return {
    host: m.name,
    role,
    state: m.stateStr,
    healthy: m.health === 1 && [1, 2, 7].includes(m.state),
    lagSec,
    pingMs: m.pingMs,
    votes: m.votes,
    priority: m.priority,
    self: m.self || undefined,
  };
}

function replSetNotes(members: ReplMember[]): string[] {
  const notes: string[] = [];
  if (!members.some((m) => m.state === 1)) notes.push("no PRIMARY");
  const voters = members.filter((m) => m.votes > 0).length;
  if (voters > 0 && voters % 2 === 0) notes.push(`${voters} voting members (even)`);
  if (members.some((m) => m.arbiterOnly || m.state === 7)) notes.push("has arbiter");
  const down = members.filter((m) => m.health !== 1).length;
  if (down) notes.push(`${down} member(s) down`);
  return notes;
}

function fromSharding(facts: CollectedFacts): { groups: TopologyGroup[]; partial: boolean } {
  const sh = facts.sharding!;
  const groups: TopologyGroup[] = [];

  const routers = sh.mongos && sh.mongos.length > 0
    ? sh.mongos.map((r) => ({
        host: r.host,
        role: "MONGOS" as const,
        healthy: true,
        version: r.version,
        self: r.host === facts.serverStatus?.host || undefined,
      }))
    : facts.serverStatus
      ? [{ host: facts.serverStatus.host, role: "MONGOS" as const, healthy: true, version: facts.serverStatus.version, self: true }]
      : [];
  if (routers.length) {
    groups.push({ id: "routers", kind: "routers", label: `Routers (${routers.length} mongos)`, nodes: routers, notes: [] });
  }

  if (sh.configServer) {
    groups.push({
      id: "config",
      kind: "configServer",
      label: `Config servers${sh.configServer.rsName ? ` "${sh.configServer.rsName}"` : ""}`,
      nodes: sh.configServer.hosts.map((h) => ({ host: h, role: "OTHER", healthy: true })),
      notes: [],
    });
  }

  for (const s of sh.shards) {
    groups.push({
      id: `shard:${s.id}`,
      kind: "shard",
      label: `Shard ${s.id}${s.rsName && s.rsName !== s.id ? ` (${s.rsName})` : ""}`,
      // Per-member roles aren't known from mongos; mark them neutrally.
      nodes: s.hosts.map((h) => ({ host: h, role: "OTHER", healthy: true })),
      notes: s.draining ? ["draining"] : [],
    });
  }
  // Member roles inside shards/config RS are unknown when scanned via mongos.
  return { groups, partial: true };
}

function fromAtlas(facts: CollectedFacts): TopologyGroup[] {
  const procs = facts.atlas!.processes;
  const byGroup = new Map<string, TopologyGroup>();
  for (const p of procs) {
    const t = p.typeName.toUpperCase();
    const isMongos = t.includes("MONGOS");
    const isConfig = t.includes("CONFIG");
    const key = isMongos ? "routers" : isConfig ? `config:${p.replicaSetName ?? ""}` : `rs:${p.replicaSetName ?? "standalone"}`;
    let g = byGroup.get(key);
    if (!g) {
      g = isMongos
        ? { id: key, kind: "routers", label: "Routers (mongos)", nodes: [], notes: [] }
        : isConfig
          ? { id: key, kind: "configServer", label: `Config servers${p.replicaSetName ? ` "${p.replicaSetName}"` : ""}`, nodes: [], notes: [] }
          : p.replicaSetName
            ? {
                id: key,
                kind: facts.topology.type === "sharded" ? "shard" : "replicaSet",
                label: `${facts.topology.type === "sharded" ? "Shard" : "Replica set"} "${p.replicaSetName}"`,
                nodes: [],
                notes: [],
              }
            : { id: key, kind: "standalone", label: "Standalone", nodes: [], notes: [] };
      byGroup.set(key, g);
    }
    const role: NodeRole = isMongos
      ? "MONGOS"
      : t.includes("PRIMARY")
        ? "PRIMARY"
        : t.includes("SECONDARY")
          ? "SECONDARY"
          : t.includes("ARBITER")
            ? "ARBITER"
            : t === "STANDALONE"
              ? "STANDALONE"
              : "OTHER";
    g.nodes.push({ host: `${p.hostname}:${p.port}`, role, state: p.typeName, healthy: true, version: p.version });
  }
  for (const g of byGroup.values()) {
    if ((g.kind === "replicaSet" || g.kind === "shard" || g.kind === "configServer") &&
        !g.nodes.some((n) => n.role === "PRIMARY")) {
      // Config-server process types often don't encode PRIMARY/SECONDARY.
      if (g.kind !== "configServer") g.notes.push("no PRIMARY");
    }
  }
  const order = { routers: 0, configServer: 1, shard: 2, replicaSet: 3, standalone: 4 } as const;
  return [...byGroup.values()].sort((a, b) => order[a.kind] - order[b.kind] || a.label.localeCompare(b.label));
}

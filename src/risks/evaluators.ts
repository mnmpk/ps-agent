import type { CollectedFacts } from "../core/types.js";
import type { RiskCatalogEntry, RiskAssessment, RiskStatus } from "./types.js";

/**
 * Deterministic evaluators for risk-register entries that can be checked from
 * collected facts. Each evaluator is matched to a catalog risk by a keyword
 * predicate on the risk NAME (robust to id/row changes across register
 * versions) and returns detected / clear / unknown with evidence.
 *
 * Risks with no evaluator are handled elsewhere: shown as "manual" review, or
 * passed to the LLM matcher as "suggested" candidates.
 */
export interface RiskEvaluator {
  /** True if this evaluator handles the given catalog risk. */
  matches: (risk: RiskCatalogEntry) => boolean;
  /** Evaluate against facts → status + evidence. */
  evaluate: (facts: CollectedFacts) => {
    status: Extract<RiskStatus, "detected" | "clear" | "unknown">;
    detail?: string;
    evidence?: Record<string, unknown>;
  };
}

const nameHas =
  (...terms: string[]) =>
  (r: RiskCatalogEntry) => {
    const n = (r.name + " " + r.description).toLowerCase();
    return terms.every((t) => n.includes(t.toLowerCase()));
  };

const EVALUATORS: RiskEvaluator[] = [
  // --- EOL MongoDB version (lifecycle-date based; covers "Version X in use") ---
  {
    matches: (r) =>
      (/\beol\b|end.of.life/i.test(r.name + " " + r.description) && /version/i.test(r.name + " " + r.description)) ||
      /^version \d+\.\d+(\.\d+)? in use$/i.test(r.name.trim()),
    evaluate: (f) => {
      const v = mongoVersion(f);
      if (!v) return { status: "unknown" };
      const eol = eolDate(v);
      if (!eol) return { status: "unknown", detail: `No lifecycle date known for MongoDB ${v}.`, evidence: { version: v } };
      const past = eol.getTime() <= Date.now();
      return past
        ? { status: "detected", detail: `Running MongoDB ${v}, end-of-life since ${eol.toISOString().slice(0, 10)}.`, evidence: { version: v, eol: eol.toISOString().slice(0, 10) } }
        : { status: "clear", detail: `MongoDB ${v} is supported until ${eol.toISOString().slice(0, 10)}.`, evidence: { version: v, eol: eol.toISOString().slice(0, 10) } };
    },
  },
  // --- Encryption At Rest not enabled ---
  {
    matches: (r) => /encryption at rest|\bEAR\b/i.test(r.name),
    evaluate: (f) => {
      const ss: any = f.serverStatus;
      const enabled =
        f.serverStatus?.encryptionAtRest ??
        ss?.encryptionAtRest?.encryptionEnabled ??
        ss?.security?.encryptionAtRest ??
        f.startupOptions?.encryptionEnabled;
      if (enabled == null) return { status: "unknown", detail: "EAR status not in collected data." };
      return enabled
        ? { status: "clear", detail: "Encryption at rest is enabled." }
        : { status: "detected", detail: "Encryption at rest is NOT enabled." };
    },
  },
  // --- Journaling disabled ---
  {
    matches: (r) => /journaling/i.test(r.name) && /false|disabl/i.test(r.name + r.description),
    evaluate: (f) => {
      const v = mongoVersion(f);
      const wcj = f.replSetStatus?.config?.writeConcernMajorityJournalDefault;
      const journal = f.startupOptions?.journalEnabled;
      const defJ = f.serverStatus?.defaultWriteConcern?.j;
      if (journal === false) return { status: "detected", detail: "storage.journal.enabled is false.", evidence: { journalEnabled: false } };
      if (wcj === false) {
        return { status: "detected", detail: "writeConcernMajorityJournalDefault is false — majority writes are acknowledged before being journaled.", evidence: { writeConcernMajorityJournalDefault: false } };
      }
      if (defJ === false) return { status: "detected", detail: "Default write concern sets j:false.", evidence: { defaultWriteConcern: f.serverStatus?.defaultWriteConcern } };
      if (wcj === true || (v && majorOf(v) >= 6.1)) {
        return { status: "clear", detail: `Journaling is enforced${wcj === true ? " (writeConcernMajorityJournalDefault: true)" : ` (cannot be disabled on ${v})`}.` };
      }
      return { status: "unknown", detail: "Journaling settings not in collected data (application j:false usage needs review)." };
    },
  },
  // --- Oplog window too small ---
  {
    matches: nameHas("oplog window"),
    evaluate: (f) => {
      const hours = f.replSetStatus?.oplogWindowHours;
      if (hours == null) return { status: "unknown", detail: "Oplog window not available in collected data." };
      return hours < 24
        ? { status: "detected", detail: `Oplog window is ~${hours.toFixed(1)}h (< 24h).`, evidence: { oplogWindowHours: hours } }
        : { status: "clear", detail: `Oplog window ~${hours.toFixed(1)}h.`, evidence: { oplogWindowHours: hours } };
    },
  },
  // --- Unnecessary / unused indexes ---
  {
    matches: (r) => /unnecessary index|unused index/i.test(r.name),
    evaluate: (f) => {
      if (!f.indexUsage) return { status: "unknown" };
      const unused = f.indexUsage.filter((i) => i.name !== "_id_" && !isIdOnly(i.keys) && i.ops === 0);
      return unused.length > 0
        ? {
            status: "detected",
            detail: `${unused.length} index(es) with zero recorded accesses since the last restart.`,
            evidence: { indexes: unused.map((i) => idxLabel(i)).slice(0, 30) },
          }
        : { status: "clear", detail: "No unused indexes detected." };
    },
  },
  // --- Redundant indexes (prefix of another on the same collection) ---
  {
    matches: (r) => /redundant index/i.test(r.name),
    evaluate: (f) => {
      if (!f.indexUsage || f.indexUsage.length === 0) return { status: "unknown" };
      const red = redundantIndexes(f.indexUsage);
      return red.length > 0
        ? { status: "detected", detail: `${red.length} index(es) are a prefix of another index on the same collection.`, evidence: { redundant: red.slice(0, 30) } }
        : { status: "clear", detail: "No prefix-redundant indexes found." };
    },
  },
  // --- Too many indexes on one collection ---
  {
    matches: (r) => /collection has \d+ indexes|too many indexes/i.test(r.name),
    evaluate: (f) => {
      if (!f.indexUsage || f.indexUsage.length === 0) return { status: "unknown" };
      const per = new Map<string, number>();
      for (const i of f.indexUsage) {
        if (!i.collection) continue;
        const k = `${i.db}.${i.collection}`;
        per.set(k, (per.get(k) ?? 0) + 1);
      }
      const heavy = [...per].filter(([, n]) => n > 20).sort((a, b) => b[1] - a[1]);
      return heavy.length
        ? { status: "detected", detail: `${heavy.length} collection(s) with > 20 indexes (max ${heavy[0]![1]}).`, evidence: { collections: Object.fromEntries(heavy.slice(0, 10)) } }
        : { status: "clear", detail: "No collection has more than 20 indexes." };
    },
  },
  // --- Missing indexes (COLLSCAN in slow queries) ---
  {
    matches: (r) => /missing index/i.test(r.name),
    evaluate: (f) => {
      if (!f.log) return { status: "unknown", detail: "Needs mongod.log (slow-query COLLSCANs)." };
      const n = f.log.collscanCount ?? 0;
      return n > 0
        ? { status: "detected", detail: `${n} slow quer${n === 1 ? "y" : "ies"} ran a COLLSCAN.`, evidence: { collscanCount: n, namespaces: f.log.collscanNamespaces } }
        : { status: "clear", detail: "No COLLSCAN slow queries in the log window." };
    },
  },
  // --- Storage capacity insufficient for growth ---
  {
    matches: nameHas("storage capacity"),
    evaluate: (f) => {
      const s = f.storage;
      if (!s?.fsUsedBytes || !s?.fsTotalBytes) return { status: "unknown" };
      const pct = (s.fsUsedBytes / s.fsTotalBytes) * 100;
      return pct >= 70
        ? { status: "detected", detail: `Disk ${pct.toFixed(0)}% used.`, evidence: { usedPct: Number(pct.toFixed(1)) } }
        : { status: "clear", detail: `Disk ${pct.toFixed(0)}% used.`, evidence: { usedPct: Number(pct.toFixed(1)) } };
    },
  },
  // --- Incompatible / old driver versions ---
  {
    matches: (r) => /driver/i.test(r.name) && /incompatible|version|outdated/i.test(r.name),
    evaluate: (f) => {
      const drivers = f.log?.drivers;
      if (!drivers || drivers.length === 0) {
        return { status: "unknown", detail: "Needs mongod.log (client metadata) to see driver versions." };
      }
      const old = drivers.filter((d) => isOutdatedDriver(d.name, d.version, mongoVersion(f)));
      return old.length
        ? {
            status: "detected",
            detail: `${old.length} outdated driver(s) connecting, e.g. ${old[0]!.name} ${old[0]!.version} (${old[0]!.count} connections).`,
            evidence: { outdated: old.slice(0, 10).map((d) => `${d.name} ${d.version} ×${d.count}`) },
          }
        : { status: "clear", detail: `${drivers.length} driver version(s) seen; none flagged as outdated.`, evidence: { drivers: drivers.slice(0, 10).map((d) => `${d.name} ${d.version}`) } };
    },
  },
  // --- Log redaction not enabled ---
  {
    matches: nameHas("log redaction"),
    evaluate: (f) => {
      const v = param(f, "redactClientLogData");
      if (v == null) return { status: "unknown" };
      return v === true
        ? { status: "clear", detail: "Log redaction (redactClientLogData) is enabled." }
        : { status: "detected", detail: "Log redaction is NOT enabled (redactClientLogData=false).", evidence: { redactClientLogData: v } };
    },
  },
  // --- TLS allowed / preferred but not enforced / disabled ---
  {
    matches: (r) =>
      (/\btls\b/i.test(r.name) && /(not enforced|allowed|disabl)/i.test(r.name + r.description)) ||
      /^prefer\s*tls$/i.test(r.name.trim()),
    evaluate: (f) => {
      const mode =
        param(f, "tlsMode") ??
        f.startupOptions?.tlsMode ??
        (f.serverStatus?.security?.tlsEnabled === false ? "disabled" : undefined);
      if (mode == null) return { status: "unknown" };
      const m = String(mode);
      if (m === "disabled" || m === "allowTLS" || m === "preferTLS" || m === "allowSSL" || m === "preferSSL") {
        return { status: "detected", detail: `TLS mode is "${m}" (not enforced).`, evidence: { tlsMode: m } };
      }
      return { status: "clear", detail: `TLS mode is "${m}".`, evidence: { tlsMode: m } };
    },
  },
  // --- enableReadConcernMajority disabled ---
  {
    matches: nameHas("enablereadconcernmajority"),
    evaluate: (f) => {
      const v =
        param(f, "enableMajorityReadConcern") ??
        param(f, "enableReadConcernMajority") ??
        f.startupOptions?.enableMajorityReadConcern;
      const ver = mongoVersion(f);
      if (v == null) {
        // 5.0+ can't disable it (except PSA); absence there means enabled.
        return ver && majorOf(ver) >= 5
          ? { status: "clear", detail: `Majority read concern is always enabled on ${ver}.` }
          : { status: "unknown" };
      }
      return v === false
        ? { status: "detected", detail: "enableMajorityReadConcern is disabled.", evidence: { enableMajorityReadConcern: v } }
        : { status: "clear", detail: "Majority read concern is enabled." };
    },
  },
  // --- NUMA enabled (interleave not set) ---
  {
    matches: (r) => /numa/i.test(r.name),
    evaluate: (f) => {
      const numa = f.os?.numa ?? f.hostInfo?.numaEnabled;
      if (numa == null) return { status: "unknown" };
      return numa === true
        ? { status: "detected", detail: "NUMA is enabled on the host (ensure numactl interleave for mongod).", evidence: { numaEnabled: true } }
        : { status: "clear", detail: "NUMA not enabled." };
    },
  },
  // --- Low max file descriptors (mdiag ulimit) ---
  {
    matches: nameHas("file descriptor"),
    evaluate: (f) => {
      const soft = f.os?.openFilesLimit;
      if (soft == null) return { status: "unknown", detail: "File-descriptor limit needs an mdiag or FTDC import." };
      return soft < 64000
        ? { status: "detected", detail: `Max open files ${soft} (< 64000 recommended).`, evidence: { openFilesLimit: soft } }
        : { status: "clear", detail: `Max open files ${soft}.` };
    },
  },
  // --- Transparent HugePages (mdiag) — 'never' before 8.0, 'always' on 8.0+ (TCMalloc) ---
  {
    matches: (r) => /hugepage|transparent huge/i.test(r.name),
    evaluate: (f) => {
      const thp = f.os?.transparentHugePages;
      if (thp == null) return { status: "unknown", detail: "THP status needs an mdiag import (Linux)." };
      const v = mongoVersion(f);
      if (v && majorOf(v) >= 8) {
        return /always/i.test(thp)
          ? { status: "clear", detail: `THP = "${thp}" (expected 'always' on MongoDB ${v}).` }
          : { status: "detected", detail: `THP = "${thp}"; MongoDB ${v} expects 'always' for TCMalloc per-CPU caches.`, evidence: { thp, version: v } };
      }
      return /always|madvise/i.test(thp)
        ? { status: "detected", detail: `Transparent HugePages = "${thp}" (should be 'never' before 8.0).`, evidence: { thp, defrag: f.os?.thpDefrag } }
        : { status: "clear", detail: `THP = "${thp}".` };
    },
  },
  // --- Swappiness (mdiag sysctl) ---
  {
    matches: (r) => /swappiness/i.test(r.name),
    evaluate: (f) => {
      const s = f.os?.swappiness;
      if (s == null) return { status: "unknown", detail: "Swappiness needs an mdiag import." };
      return s > 1
        ? { status: "detected", detail: `vm.swappiness=${s} (recommend 1).`, evidence: { swappiness: s } }
        : { status: "clear", detail: `vm.swappiness=${s}.` };
    },
  },
  // --- Kernel max_map_count (mdiag sysctl) ---
  {
    matches: (r) => /max.?map.?count/i.test(r.name),
    evaluate: (f) => {
      const v = f.os?.maxMapCount;
      if (v == null) return { status: "unknown", detail: "max_map_count needs an mdiag import." };
      return v < 128000
        ? { status: "detected", detail: `vm.max_map_count=${v} (recommend >= 128000).`, evidence: { maxMapCount: v } }
        : { status: "clear", detail: `vm.max_map_count=${v}.` };
    },
  },
  // --- TCP keepalive (mdiag sysctl) ---
  {
    matches: (r) => /keepalive/i.test(r.name),
    evaluate: (f) => {
      const v = f.os?.tcpKeepaliveTime;
      if (v == null) return { status: "unknown", detail: "TCP keepalive needs an mdiag import." };
      return v > 300
        ? { status: "detected", detail: `net.ipv4.tcp_keepalive_time=${v}s (recommend <= 300).`, evidence: { tcpKeepaliveTime: v } }
        : { status: "clear", detail: `tcp_keepalive_time=${v}s.` };
    },
  },
  // --- High disk readahead (mdiag) ---
  {
    matches: (r) => /readahead|read-ahead|read ahead/i.test(r.name),
    evaluate: (f) => {
      const ra = f.os?.readAheadKb;
      if (ra == null) return { status: "unknown", detail: "Read-ahead needs an mdiag import." };
      return ra > 256
        ? { status: "detected", detail: `Disk read_ahead_kb=${ra} (recommend <= 256 for WiredTiger).`, evidence: { readAheadKb: ra } }
        : { status: "clear", detail: `read_ahead_kb=${ra}.` };
    },
  },
  // --- SELinux enforcing (mdiag sestatus) ---
  {
    matches: (r) => /selinux/i.test(r.name),
    evaluate: (f) => {
      const s = f.os?.selinux;
      if (s == null) return { status: "unknown", detail: "SELinux status needs an mdiag import." };
      return s === "enforcing"
        ? { status: "detected", detail: `SELinux is ${s} (can cause MongoDB permission issues with custom configs).`, evidence: { selinux: s } }
        : { status: "clear", detail: `SELinux is ${s}.` };
    },
  },
  ...NEW_EVALUATORS(),
];

/**
 * Evaluators added once mongod.log / FTDC / replica-set config facts became
 * available (see README TODO #8). Kept separate for readability; order matters
 * only in that the first matching evaluator wins.
 */
function NEW_EVALUATORS(): RiskEvaluator[] {
  return [
    // --- Write concern majority not in use ---
    {
      matches: (r) => /write ?concern/i.test(r.name) && /majority/i.test(r.name) && /not|non/i.test(r.name),
      evaluate: (f) => {
        const def = f.serverStatus?.defaultWriteConcern;
        const gle = f.replSetStatus?.config?.settings?.getLastErrorDefaults;
        const w = def?.w ?? (gle && "w" in gle ? (gle.w as string | number) : undefined);
        if (w == null) return { status: "unknown", detail: "Default write concern not in collected data (application usage needs review)." };
        return w === "majority"
          ? { status: "clear", detail: `Cluster default write concern is w:"majority"${def?.source ? ` (${def.source})` : ""}. Applications may still override it.`, evidence: { defaultWriteConcern: def ?? gle } }
          : { status: "detected", detail: `Cluster default write concern is w:${JSON.stringify(w)}, not "majority".`, evidence: { defaultWriteConcern: def ?? gle } };
      },
    },
    // --- getLastErrorDefaults customized (deprecated, removed in 5.0+) ---
    {
      matches: (r) => /getlasterrordefaults/i.test(r.name),
      evaluate: (f) => {
        const cfg = f.replSetStatus?.config;
        if (!cfg) return { status: "unknown", detail: "Needs the replica-set config (replSetGetConfig / getMongoData)." };
        const gle = cfg.settings?.getLastErrorDefaults;
        const custom = gle && !(gle.w === 1 && (gle.wtimeout ?? 0) === 0 && Object.keys(gle).every((k) => k === "w" || k === "wtimeout"));
        return custom
          ? { status: "detected", detail: `settings.getLastErrorDefaults is customized (${JSON.stringify(gle)}); it is ignored on 5.0+ and should move to setDefaultRWConcern.`, evidence: { getLastErrorDefaults: gle } }
          : { status: "clear", detail: "getLastErrorDefaults is at the default." };
      },
    },
    // --- Non-standard replica-set configuration ---
    {
      matches: (r) => /non-standard replica set|replica set configuration/i.test(r.name),
      evaluate: (f) => {
        const s = f.replSetStatus?.config?.settings;
        if (!s) return { status: "unknown", detail: "Needs the replica-set config (replSetGetConfig / getMongoData)." };
        const defaults: Record<string, unknown> = {
          heartbeatIntervalMillis: 2000, heartbeatTimeoutSecs: 10, electionTimeoutMillis: 10000,
          catchUpTimeoutMillis: -1, catchUpTakeoverDelayMillis: 30000,
        };
        const diffs: Record<string, unknown> = {};
        for (const [k, d] of Object.entries(defaults)) {
          const v = (s as Record<string, unknown>)[k];
          if (v != null && v !== d) diffs[k] = v;
        }
        const gle = s.getLastErrorDefaults;
        if (gle && !(gle.w === 1 && (gle.wtimeout ?? 0) === 0)) diffs.getLastErrorDefaults = gle;
        if (s.getLastErrorModes && Object.keys(s.getLastErrorModes).length) diffs.getLastErrorModes = s.getLastErrorModes;
        return Object.keys(diffs).length
          ? { status: "detected", detail: `Replica-set settings differ from defaults: ${Object.keys(diffs).join(", ")}.`, evidence: diffs }
          : { status: "clear", detail: "Replica-set settings are at their defaults." };
      },
    },
    // --- Chained replication ---
    {
      matches: (r) => /chained replication/i.test(r.name),
      evaluate: (f) => {
        const c = f.replSetStatus?.config?.settings?.chainingAllowed;
        if (c == null) return { status: "unknown", detail: "Needs the replica-set config." };
        return c
          ? { status: "detected", detail: "Chained replication is enabled (settings.chainingAllowed: true).", evidence: { chainingAllowed: true } }
          : { status: "clear", detail: "Chained replication is disabled.", evidence: { chainingAllowed: false } };
      },
    },
    // --- PSA architecture ---
    {
      matches: (r) => /\bPSA\b|primary-secondary-arbiter/i.test(r.name),
      evaluate: (f) => {
        const ms = f.replSetStatus?.members;
        if (!ms?.length) return { status: "unknown" };
        const arb = ms.filter(isArbiter).length;
        const data = ms.length - arb;
        return arb > 0 && data === 2
          ? { status: "detected", detail: `PSA: ${data} data-bearing member(s) + ${arb} arbiter.`, evidence: { dataBearing: data, arbiters: arb } }
          : { status: "clear", detail: `${data} data-bearing member(s), ${arb} arbiter(s).`, evidence: { dataBearing: data, arbiters: arb } };
      },
    },
    // --- 4+1 / PSSSA / arbiter-with-many-secondaries patterns ---
    {
      matches: (r) => /4\+1|PSSSA|nodes \+ 1 arbiter/i.test(r.name + " " + r.description),
      evaluate: (f) => {
        const ms = f.replSetStatus?.members;
        if (!ms?.length) return { status: "unknown" };
        const arb = ms.filter(isArbiter).length;
        const data = ms.length - arb;
        const voters = ms.filter((m) => m.votes > 0).length;
        return arb > 0 && data >= 3
          ? { status: "detected", detail: `${data} data-bearing + ${arb} arbiter (${voters} voters). An arbiter alongside ≥ 3 data nodes adds a vote but no data; with w:"majority" losing a site can block writes.`, evidence: { dataBearing: data, arbiters: arb, voters } }
          : { status: "clear", detail: `${data} data-bearing member(s), ${arb} arbiter(s).` };
      },
    },
    // --- Even number of voters / no automatic failover on DC loss ---
    {
      matches: (r) => /automatic failover|even number|DC loss/i.test(r.name + " " + r.description) && !/\bPSA\b/.test(r.name),
      evaluate: (f) => {
        const ms = f.replSetStatus?.members;
        if (!ms?.length) return { status: "unknown" };
        const voters = ms.filter((m) => m.votes > 0).length;
        const dcs = dataCenters(f);
        const evidence: Record<string, unknown> = { voters, ...(dcs ? { dataCenters: dcs } : {}) };
        if (voters % 2 === 0) {
          return { status: "detected", detail: `${voters} voting members (even) — a symmetric split cannot elect a primary.`, evidence };
        }
        if (dcs && Object.keys(dcs).length === 2) {
          return { status: "detected", detail: "Members are spread over only 2 data centers; losing the majority site prevents automatic failover.", evidence };
        }
        return { status: "clear", detail: `${voters} voting members${dcs ? ` across ${Object.keys(dcs).length} data center(s)` : ""}.`, evidence };
      },
    },
    // --- Node priorities causing cross-DC primary flips ---
    {
      matches: (r) => /priority/i.test(r.name) && /election/i.test(r.name + " " + r.description),
      evaluate: (f) => {
        const ms = f.replSetStatus?.members?.filter((m) => !isArbiter(m) && m.priority > 0);
        if (!ms?.length || !f.replSetStatus?.config) return { status: "unknown", detail: "Needs the replica-set config (member priorities)." };
        const distinct = new Set(ms.map((m) => m.priority));
        return distinct.size === ms.length && ms.length > 2
          ? { status: "detected", detail: `Every electable member has a distinct priority (${[...distinct].sort((a, b) => b - a).join(", ")}); after a failover a second election returns the primary to the highest-priority node.`, evidence: { priorities: Object.fromEntries(ms.map((m) => [m.name, m.priority])) } }
          : { status: "clear", detail: `Member priorities: ${[...distinct].join(", ")}.` };
      },
    },
    // --- WiredTiger cache fill ratio ---
    {
      matches: (r) => /cache fill|wt cache/i.test(r.name),
      evaluate: (f) => {
        const c = f.serverStatus?.wiredTigerCache;
        if (!c?.maxBytes) return { status: "unknown" };
        const pct = (c.bytesInCache / c.maxBytes) * 100;
        return pct > 94
          ? { status: "detected", detail: `WiredTiger cache is ${pct.toFixed(1)}% full (eviction threshold ~95%).`, evidence: { cacheFillPct: Number(pct.toFixed(1)) } }
          : { status: "clear", detail: `WiredTiger cache is ${pct.toFixed(1)}% full.`, evidence: { cacheFillPct: Number(pct.toFixed(1)) } };
      },
    },
    // --- Audit log ---
    {
      matches: (r) => /audit log/i.test(r.name) && /no|lack|missing|without/i.test(r.name),
      evaluate: (f) => {
        const so = f.startupOptions;
        if (!so) return { status: "unknown", detail: "Needs startup options (getCmdLineOpts / getMongoData / FTDC)." };
        return so.auditLogEnabled
          ? { status: "clear", detail: `Auditing enabled (destination: ${so.auditLogDestination}).` }
          : { status: "detected", detail: "No auditLog configured in the startup options.", evidence: { auditLog: false } };
      },
    },
    // --- TLS disabledProtocols typo / legacy protocols ---
    {
      matches: (r) => /disableprotocol|disabledprotocol/i.test(r.name),
      evaluate: (f) => {
        const p = f.startupOptions?.tlsDisabledProtocols;
        if (!f.startupOptions?.tlsMode) return { status: "unknown" };
        const list = p ?? [];
        const dup = list.length !== new Set(list).size;
        const missing = ["TLS1_0", "TLS1_1"].filter((x) => !list.includes(x));
        return dup || missing.length
          ? { status: "detected", detail: `net.tls.disabledProtocols = "${list.join(",") || "(unset)"}"${dup ? " (duplicate entry)" : ""}${missing.length ? `; ${missing.join(" and ")} not disabled` : ""}.`, evidence: { disabledProtocols: list } }
          : { status: "clear", detail: `TLS 1.0 and 1.1 are disabled (${list.join(",")}).` };
      },
    },
    // --- Certificate: IP address in DNS name field (log 23237) ---
    {
      matches: (r) => /IP Address in the DNS Name/i.test(r.name),
      evaluate: (f) => logCountRisk(f, f.log?.tlsIpInDnsNameCount, "certificate(s) with an IP address in the DNS SAN field (deprecated)"),
    },
    // --- Client connecting with server's own certificate (log 23236) ---
    {
      matches: (r) => /server's own TLS certificate|own tls certificate/i.test(r.name),
      evaluate: (f) => logCountRisk(f, f.log?.tlsServerOwnCertCount, "connection(s) presenting the server's own TLS certificate"),
    },
    // --- Deprecated commands (log warnings) ---
    {
      matches: (r) => /deprecated command/i.test(r.name),
      evaluate: (f) => {
        if (!f.log) return { status: "unknown", detail: "Needs mongod.log." };
        const d = f.log.deprecations ?? [];
        return d.length
          ? { status: "detected", detail: `${d.reduce((n, x) => n + x.count, 0)} deprecation warning(s), e.g. "${d[0]!.msg}".`, evidence: { deprecations: d.slice(0, 5) } }
          : { status: "clear", detail: "No deprecation warnings in the log window." };
      },
    },
    // --- BI Connector in use (client metadata) ---
    {
      matches: (r) => /\bBI Connector\b/i.test(r.name),
      evaluate: (f) => {
        const names = [...(f.log?.drivers ?? []).map((d) => d.name), ...(f.log?.appNames ?? []).map((a) => a.name)];
        if (!f.log) return { status: "unknown", detail: "Needs mongod.log (client metadata)." };
        const bi = names.filter((n) => /mongosqld|bi[ -]?connector|mongodrdl/i.test(n));
        return bi.length
          ? { status: "detected", detail: `BI Connector clients seen: ${[...new Set(bi)].join(", ")}.`, evidence: { clients: [...new Set(bi)] } }
          : { status: "clear", detail: "No BI Connector clients seen in the log window." };
      },
    },
    // --- findAndModify load ---
    {
      matches: (r) => /findAndModify/i.test(r.name),
      evaluate: (f) => {
        if (!f.log) return { status: "unknown", detail: "Needs mongod.log (slow queries)." };
        const n = f.log.findAndModifySlowCount ?? 0;
        return n > 0
          ? { status: "detected", detail: `${n} slow findAndModify operation(s) in the log window.`, evidence: { findAndModifySlowCount: n } }
          : { status: "clear", detail: "No slow findAndModify operations in the log window." };
      },
    },
    // --- No maxTimeMS on long-running reads ---
    {
      matches: (r) => /maxTimeMS/i.test(r.name),
      evaluate: (f) => {
        if (!f.log) return { status: "unknown", detail: "Needs mongod.log (slow queries)." };
        const n = f.log.longOpsWithoutMaxTimeMS ?? 0;
        return n > 0
          ? { status: "detected", detail: `${n} read(s) ran ≥ 10s without maxTimeMS.`, evidence: { longOpsWithoutMaxTimeMS: n } }
          : { status: "clear", detail: "No ≥ 10s reads without maxTimeMS in the log window." };
      },
    },
    // --- Log rotation not configured ---
    {
      matches: (r) => /log (file )?rotation/i.test(r.name),
      evaluate: (f) => {
        const so = f.startupOptions;
        const rotated = (f.log?.logRotationCount ?? 0) > 0;
        if (rotated) return { status: "clear", detail: `Log rotation observed (${f.log!.logRotationCount} rotation(s) in the log window).` };
        if (so?.logDestination && so.logDestination !== "file") return { status: "clear", detail: `Logging to ${so.logDestination}.` };
        if (!f.log) return { status: "unknown", detail: "Needs mongod.log to see whether rotation happens." };
        const days = logSpanDays(f);
        return days != null && days >= 2
          ? { status: "detected", detail: `No log rotation in ${days.toFixed(1)} days of log${so?.logRotate ? ` (systemLog.logRotate: ${so.logRotate})` : ""}.`, evidence: { logSpanDays: Number(days.toFixed(1)) } }
          : { status: "unknown", detail: "Log window too short to judge rotation." };
      },
    },
    // --- Short FTDC retention ---
    {
      matches: (r) => /FTDC retention|ftdc.*retention/i.test(r.name),
      evaluate: (f) => {
        const mb = num(param(f, "diagnosticDataCollectionDirectorySizeMB"));
        if (mb == null) return { status: "unknown" };
        return mb < 500
          ? { status: "detected", detail: `diagnosticDataCollectionDirectorySizeMB = ${mb} (< 500).`, evidence: { diagnosticDataCollectionDirectorySizeMB: mb } }
          : { status: "clear", detail: `diagnosticDataCollectionDirectorySizeMB = ${mb}.` };
      },
    },
    // --- minSnapshotHistoryWindowInSeconds high ---
    {
      matches: (r) => /minSnapshotHistoryWindowInSeconds/i.test(r.name),
      evaluate: (f) => {
        const v = num(param(f, "minSnapshotHistoryWindowInSeconds"));
        if (v == null) return { status: "unknown" };
        return v > 5
          ? { status: "detected", detail: `minSnapshotHistoryWindowInSeconds = ${v} (recommend 5).`, evidence: { minSnapshotHistoryWindowInSeconds: v } }
          : { status: "clear", detail: `minSnapshotHistoryWindowInSeconds = ${v}.` };
      },
    },
    // --- Retryable writes disabled ---
    {
      matches: (r) => /retryable writes/i.test(r.name),
      evaluate: (f) => {
        const v = param(f, "retryableWritesEnabled") ?? param(f, "enableRetryableWrites");
        if (v === false) return { status: "detected", detail: "Retryable writes are disabled server-side.", evidence: { retryableWrites: false } };
        return { status: "unknown", detail: "Retryable writes are a client setting (retryWrites=false in the connection string) — needs application review." };
      },
    },
    // --- 6.0 aggregation regression (SBE) ---
    {
      matches: (r) => /6\.0/.test(r.name) && /aggregation|performance degradation/i.test(r.name),
      evaluate: (f) => {
        const v = mongoVersion(f);
        if (!v) return { status: "unknown" };
        const [maj, min, patch] = v.split(".").map(Number);
        if (maj !== 6 || min !== 0) return { status: "clear", detail: `Not running 6.0 (${v}).` };
        const forced = param(f, "internalQueryForceClassicEngine");
        const ctl = param(f, "internalQueryFrameworkControl");
        const classic = forced === true || ctl === "forceClassicEngine" || (patch ?? 0) >= 18;
        return classic
          ? { status: "clear", detail: `MongoDB ${v}: SBE disabled for these pipelines (6.0.18+ or classic engine forced).` }
          : { status: "detected", detail: `MongoDB ${v} < 6.0.18 with SBE enabled (SERVER-91570).`, evidence: { version: v, internalQueryFrameworkControl: ctl } };
      },
    },
    // --- 8.0 needs THP enabled (TCMalloc per-CPU caches) ---
    {
      matches: (r) => /8\.0/.test(r.name) && /THP|huge ?pages/i.test(r.name),
      evaluate: (f) => {
        const v = mongoVersion(f);
        const thp = f.os?.transparentHugePages;
        if (thp == null) return { status: "unknown", detail: "THP setting needs an mdiag import." };
        const enabled = /always/i.test(thp);
        if (v && majorOf(v) < 8) {
          return {
            status: "clear",
            detail: `Running ${v} (pre-8.0, THP "${thp}"). When upgrading to 8.0, set THP to "always" for TCMalloc.`,
            evidence: { thp, version: v },
          };
        }
        return enabled
          ? { status: "clear", detail: `THP is "${thp}".` }
          : { status: "detected", detail: `MongoDB ${v ?? "8.0+"} with THP "${thp}" (should be "always").`, evidence: { thp } };
      },
    },
    // --- OS not supported for the running / target version ---
    {
      matches: (r) => /Amazon Linux 2|RHEL 7|not be supported for MongoDB/i.test(r.name),
      evaluate: (f) => {
        const os = f.hostInfo?.os ?? f.nodes?.find((n) => n.os)?.os;
        if (!os) return { status: "unknown", detail: "OS not in collected data." };
        const v = mongoVersion(f);
        const legacy = /Amazon Linux (release )?2\b(?!0)|Red Hat Enterprise Linux.*release 7\.|CentOS.*release 7\.|SUSE.*12/i.test(os);
        if (!legacy) return { status: "clear", detail: `OS: ${os}.` };
        return { status: "detected", detail: `${os} is not supported by MongoDB 8.0+${v ? ` (running ${v})` : ""}; it blocks upgrades past 7.0.`, evidence: { os } };
      },
    },
    // --- Sharded cluster data imbalance (shard count only; per-collection balance needs config DB) ---
    {
      matches: (r) => /sharded cluster data imbalance|imbalance/i.test(r.name),
      evaluate: (f) => {
        if (f.topology.type !== "sharded") return { status: "clear", detail: "Not a sharded cluster." };
        const draining = f.sharding?.shards.filter((s) => s.draining).map((s) => s.id) ?? [];
        return draining.length
          ? { status: "detected", detail: `Shard(s) draining: ${draining.join(", ")}.`, evidence: { draining } }
          : { status: "unknown", detail: "Per-collection balance needs config.chunks / $shardedDataDistribution." };
      },
    },
    // --- Storage for MongoDB logs ---
    {
      matches: (r) => /disk space for mongodb logs/i.test(r.name),
      evaluate: (f) => {
        const s = f.storage;
        if (!s?.fsTotalBytes || !s.fsUsedBytes) return { status: "unknown" };
        const pct = (s.fsUsedBytes / s.fsTotalBytes) * 100;
        return pct >= 85
          ? { status: "detected", detail: `Data partition ${pct.toFixed(0)}% used (log partition not separately visible).`, evidence: { usedPct: Number(pct.toFixed(1)) } }
          : { status: "unknown", detail: "Log partition usage isn't collected separately (data partition is fine)." };
      },
    },
  ];
}

// --- helpers ---------------------------------------------------------------

/**
 * MongoDB server end-of-life dates (MongoDB Software Lifecycle Schedules,
 * https://www.mongodb.com/legal/support-policy/lifecycles). Rapid releases
 * (x.1–x.3) have short lives; listed where known.
 */
const EOL_DATES: Record<string, string> = {
  "3.0": "2018-02-28", "3.2": "2018-09-30", "3.4": "2020-01-31", "3.6": "2021-04-30",
  "4.0": "2022-04-30", "4.2": "2023-04-30", "4.4": "2024-02-29", "5.0": "2024-10-31",
  "6.0": "2025-07-31", "7.0": "2027-08-31", "8.0": "2029-10-31", "8.2": "2026-07-31",
  "8.3": "2029-10-31", "9.0": "2031-10-31",
};

function eolDate(version: string): Date | undefined {
  const [maj, min] = version.split(".");
  const d = EOL_DATES[`${maj}.${min}`];
  return d ? new Date(`${d}T23:59:59Z`) : undefined;
}

function mongoVersion(f: CollectedFacts): string | undefined {
  const v = f.serverStatus?.version && f.serverStatus.version !== "0.0.0" && f.serverStatus.version !== "unknown"
    ? f.serverStatus.version
    : f.topology.mongoVersion;
  return v && v !== "unknown" && v !== "0.0.0" ? v : undefined;
}

function majorOf(v: string): number {
  const [a, b] = v.split(".");
  return Number(a) + Number(b ?? 0) / 10;
}

function isArbiter(m: { arbiterOnly?: boolean; state: number }): boolean {
  return !!m.arbiterOnly || m.state === 7;
}

function isIdOnly(keys: Record<string, unknown>): boolean {
  const k = Object.keys(keys);
  return k.length === 1 && k[0] === "_id";
}

function idxLabel(i: { db: string; collection: string; name: string }): string {
  return i.collection ? `${i.db}.${i.collection}:${i.name}` : i.name;
}

/** Indexes whose key pattern is a strict prefix of another index on the same collection. */
function redundantIndexes(idx: Array<{ db: string; collection: string; name: string; keys: Record<string, unknown> }>): string[] {
  const byColl = new Map<string, typeof idx>();
  for (const i of idx) {
    if (!i.collection) continue; // can't group without a namespace
    const k = `${i.db}.${i.collection}`;
    byColl.set(k, [...(byColl.get(k) ?? []), i]);
  }
  const out: string[] = [];
  for (const list of byColl.values()) {
    for (const a of list) {
      const ak = Object.entries(a.keys);
      if (ak.length === 0 || isIdOnly(a.keys)) continue;
      const covered = list.some((b) => {
        if (b === a) return false;
        const bk = Object.entries(b.keys);
        return bk.length > ak.length && ak.every(([k, v], i) => bk[i]![0] === k && String(bk[i]![1]) === String(v));
      });
      if (covered) out.push(idxLabel(a));
    }
  }
  return out;
}

/** Data centers from member tags (dc / datacenter / region / site), if tagged. */
function dataCenters(f: CollectedFacts): Record<string, number> | undefined {
  const tags = f.replSetStatus?.config?.memberTags;
  if (!tags) return undefined;
  const out: Record<string, number> = {};
  for (const t of Object.values(tags)) {
    const dc = t.dc ?? t.DC ?? t.datacenter ?? t.dataCenter ?? t.region ?? t.site;
    if (dc) out[dc] = (out[dc] ?? 0) + 1;
  }
  return Object.keys(out).length ? out : undefined;
}

function logCountRisk(f: CollectedFacts, n: number | undefined, what: string): ReturnType<RiskEvaluator["evaluate"]> {
  if (!f.log) return { status: "unknown", detail: "Needs mongod.log." };
  return n && n > 0
    ? { status: "detected", detail: `${n} log warning(s): ${what}.`, evidence: { count: n } }
    : { status: "clear", detail: `No ${what} in the log window.` };
}

function logSpanDays(f: CollectedFacts): number | undefined {
  const a = f.log?.firstTs ? Date.parse(f.log.firstTs) : NaN;
  const b = f.log?.lastTs ? Date.parse(f.log.lastTs) : NaN;
  return Number.isFinite(a) && Number.isFinite(b) ? (b - a) / 86_400_000 : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/**
 * Minimum driver versions with full (✓) support per server release. Java values
 * are from MongoDB's client compatibility tables; the others are the 6.0-era
 * minimums (a conservative floor — anything older is clearly outdated).
 */
const DRIVER_MIN: Array<{ match: RegExp; minFor: (serverMajor: number) => string }> = [
  {
    match: /^mongo-java-driver/i,
    minFor: (s) => (s >= 8 ? "5.2" : s >= 7 ? "4.10" : s >= 6 ? "4.7" : s >= 5 ? "4.3" : "4.1"),
  },
  { match: /^nodejs(\||$)/i, minFor: () => "4.8" },
  { match: /^PyMongo/i, minFor: () => "4.2" },
  { match: /^mongo-go-driver/i, minFor: () => "1.10" },
  { match: /^mongo-csharp-driver/i, minFor: () => "2.17" },
];

export function isOutdatedDriver(name: string, version: string, server: string | undefined): boolean {
  // Java "legacy" API (3.x mongo-java-driver|legacy) is outdated regardless.
  if (/\|legacy\b/i.test(name)) return true;
  if (/^nodejs\|mongosh/i.test(name)) return false; // shell, not an application driver
  const rule = DRIVER_MIN.find((r) => r.match.test(name));
  if (!rule) return false;
  const v = version.split("|")[0]!.trim();
  const sm = server ? majorOf(server) : 6;
  return cmpVersion(v, rule.minFor(sm)) < 0;
}

function cmpVersion(a: string, b: string): number {
  const pa = a.split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
  const pb = b.split(/[.\-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

/** Read a server parameter value (getParameter '*'), unwrapping common shapes. */
function param(f: CollectedFacts, key: string): unknown {
  const p = f.serverParameters?.[key];
  if (p && typeof p === "object" && "$numberInt" in (p as any)) return Number((p as any).$numberInt);
  if (p && typeof p === "object" && "$numberLong" in (p as any)) return Number((p as any).$numberLong);
  return p;
}

/**
 * Assess every catalog risk against the facts. Risks with a matching evaluator
 * get detected/clear/unknown; the rest are left as "manual" (caller may hand
 * those to the LLM matcher as "suggested").
 */
export function evaluateRisks(
  catalog: RiskCatalogEntry[],
  facts: CollectedFacts,
): RiskAssessment[] {
  return catalog.map((risk) => {
    const evaluator = EVALUATORS.find((e) => e.matches(risk));
    if (!evaluator) return { risk, status: "manual" as RiskStatus };
    const res = evaluator.evaluate(facts);
    return { risk, status: res.status, detail: res.detail, evidence: res.evidence };
  });
}

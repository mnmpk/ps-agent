import type { LogFacts } from "../../core/types.js";

/**
 * Parses a MongoDB `mongod.log` file in the structured JSON format (MongoDB
 * 4.4+). The file is newline-delimited JSON: one object per line, each shaped
 *
 *   { "t": {"$date": "..."}, "s": "I|W|E|F|D1..", "c": "<COMPONENT>",
 *     "id": <number>, "ctx": "<thread>", "msg": "<message>", "attr": {...} }
 *
 * We distill the stream into two complementary outputs:
 *  - `log` (LogFacts): rolled-up operational signals (errors, elections,
 *    restarts, storage warnings, assertions, connection churn, …) consumed by
 *    the `log.*` health checks.
 *  - `slowQueryLines`: the raw JSON lines whose msg is "Slow query", handed to
 *    the existing capacity slow-query aggregator (src/capacity/slowQuery.ts).
 *
 * Pure + defensive: malformed lines are skipped (counted in warnings), never
 * throws on bad content. Throws only when NOT a single structured line parses,
 * so callers can report "not a recognized mongod.log".
 */

export interface ParsedMongodLog {
  log: LogFacts;
  /** Raw JSON lines for msg "Slow query" (for aggregateSlowQueries). */
  slowQueryLines: string[];
  /** Hostname from a startup line, if any (for node reconciliation). */
  host?: string;
}

/** The subset of a structured log entry we read. */
interface LogEntry {
  s?: string; // severity: I W E F D1..D5
  c?: string; // component: REPL, STORAGE, NETWORK, CONTROL, …
  id?: number;
  ctx?: string;
  msg?: string;
  attr?: Record<string, unknown>;
  t?: unknown; // { $date: "..." } or string
}

/**
 * Stateful, streaming accumulator for mongod.log lines. Feed it one line at a
 * time with `addLine()`, then call `finish()`. This lets both the in-memory
 * (`parseMongodLog`) and the streaming (`parseMongodLogFile`) entry points share
 * the exact per-line logic without ever holding the whole file — essential for
 * multi-hundred-MB production logs.
 */
export class MongodLogAccumulator {
  private readonly warnings: string[] = [];
  private readonly log: LogFacts = {
    errorCount: 0,
    fatalCount: 0,
    warningCount: 0,
    totalLines: 0,
    startupCount: 0,
    uncleanShutdownCount: 0,
    electionCount: 0,
    stateChangeCount: 0,
    storageWarningCount: 0,
    assertionCount: 0,
    connectionsAccepted: 0,
    connectionsEnded: 0,
    slowQueryCount: 0,
    warnings: this.warnings,
  };
  private readonly slowQueryLines: string[] = [];
  private readonly errorMsgCounts = new Map<string, { count: number; sample?: string }>();
  private parsedAny = false;
  private skipped = 0;
  private host: string | undefined;
  private slowQueryLinesDropped = 0;
  private readonly driverCounts = new Map<string, number>();
  private readonly appCounts = new Map<string, number>();
  private readonly deprecationCounts = new Map<string, number>();
  private readonly collscanNs = new Map<string, number>();

  /** @param maxSlowQueryLines cap on retained raw slow-query lines (memory bound). */
  constructor(private readonly maxSlowQueryLines = Infinity) {}

  /** True once at least one structured line has been parsed. */
  get hasLines(): boolean {
    return this.parsedAny;
  }

  addLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    // Structured logs are per-line JSON objects.
    if (trimmed[0] !== "{") {
      this.skipped++;
      return;
    }
    let e: LogEntry;
    try {
      e = JSON.parse(trimmed) as LogEntry;
    } catch {
      this.skipped++;
      return;
    }
    if (!e || typeof e !== "object" || (e.s === undefined && e.msg === undefined)) {
      this.skipped++;
      return;
    }
    const log = this.log;
    this.parsedAny = true;
    log.totalLines++;

    const sev = e.s ?? "";
    const comp = (e.c ?? "").toUpperCase();
    const msg = e.msg ?? "";
    const attr = e.attr ?? {};

    // --- Timestamps (covered window) ---
    const ts = isoTs(e.t);
    if (ts) {
      if (!log.firstTs || ts < log.firstTs) log.firstTs = ts;
      if (!log.lastTs || ts > log.lastTs) log.lastTs = ts;
    }

    // --- Severity tallies ---
    if (sev === "E") log.errorCount++;
    else if (sev === "F") log.fatalCount++;
    else if (sev === "W") log.warningCount++;

    // Track the most frequent error/fatal messages for actionable findings.
    if (sev === "E" || sev === "F") {
      const key = msg || "(no message)";
      const cur = this.errorMsgCounts.get(key) ?? { count: 0, sample: sampleOf(attr) };
      cur.count++;
      this.errorMsgCounts.set(key, cur);
    }

    // --- Lifecycle: startups & shutdowns ---
    if (isStartup(msg, attr)) {
      log.startupCount++;
      const h = hostnameFrom(attr);
      if (h && !this.host) this.host = h;
      const v = versionFrom(attr);
      if (v && !log.mongoVersion) log.mongoVersion = v;
    }
    if (isUncleanShutdown(sev, msg)) log.uncleanShutdownCount++;

    // --- Replication ---
    // Elections span several log lines (dry run, vote requests, success). Count
    // only the "start" line so repeated elections aren't over-counted.
    if ((comp === "ELECTION" || comp === "REPL" || comp.startsWith("REPL_")) &&
        /(starting|conducting|calling) an election/i.test(msg)) {
      log.electionCount++;
    }
    if (comp === "REPL" || comp.startsWith("REPL_")) {
      if (isStateChange(msg)) log.stateChangeCount++;
    }

    // --- Storage / WiredTiger warnings & errors ---
    if ((comp === "STORAGE" || comp === "WT" || comp === "WTCHKPT") && (sev === "W" || sev === "E" || sev === "F")) {
      log.storageWarningCount++;
    }

    // --- Assertions / invariant failures ---
    if (isAssertion(msg)) log.assertionCount++;

    // --- Connection churn ---
    if (comp === "NETWORK") {
      if (/connection accepted/i.test(msg)) log.connectionsAccepted++;
      if (/connection ended/i.test(msg)) log.connectionsEnded++;
    }

    // --- Slow queries → hand off to the capacity aggregator ---
    if (msg === "Slow query") {
      log.slowQueryCount++;
      if (this.slowQueryLines.length < this.maxSlowQueryLines) this.slowQueryLines.push(trimmed);
      else this.slowQueryLinesDropped++;
      const plan = typeof attr["planSummary"] === "string" ? (attr["planSummary"] as string) : "";
      const ns = typeof attr["ns"] === "string" ? (attr["ns"] as string) : "";
      if (plan.startsWith("COLLSCAN") && ns && !/^(local|admin|config)\./.test(ns)) {
        log.collscanCount = (log.collscanCount ?? 0) + 1;
        bump(this.collscanNs, ns);
      }
      const cmd = attr["command"] as Record<string, unknown> | undefined;
      if (cmd && typeof cmd === "object") {
        if ("findAndModify" in cmd || "findandmodify" in cmd) {
          log.findAndModifySlowCount = (log.findAndModifySlowCount ?? 0) + 1;
        }
        const dur = Number(attr["durationMillis"] ?? 0);
        const isRead = "find" in cmd || "aggregate" in cmd || "count" in cmd || "distinct" in cmd;
        if (isRead && dur >= 10_000 && !("maxTimeMS" in cmd) && !/^(local|admin|config)\./.test(ns)) {
          log.longOpsWithoutMaxTimeMS = (log.longOpsWithoutMaxTimeMS ?? 0) + 1;
        }
      }
    }

    // --- Client metadata → drivers / app names (id 51800) ---
    if (e.id === 51800 || msg === "client metadata") {
      const doc = attr["doc"] as any;
      const d = doc?.driver;
      if (d && typeof d.name === "string") {
        // Skip server-internal clients (replication / mirroring / mongos pools).
        if (!/^(NetworkInterfaceTL|MongoDB Internal Client)/.test(d.name)) {
          bump(this.driverCounts, `${d.name}\u0000${String(d.version ?? "")}`);
        }
      }
      const app = doc?.application?.name;
      if (typeof app === "string" && app) bump(this.appCounts, app);
    }

    // --- TLS / deprecation warnings ---
    if (e.id === 23237) log.tlsIpInDnsNameCount = (log.tlsIpInDnsNameCount ?? 0) + 1;
    if (e.id === 23236) log.tlsServerOwnCertCount = (log.tlsServerOwnCertCount ?? 0) + 1;
    if (sev === "W" && /deprecated/i.test(msg) && e.id !== 23237) bump(this.deprecationCounts, msg.slice(0, 160));

    // --- Log rotation ---
    if (e.id === 23166 || /Log rotation initiated/i.test(msg)) {
      log.logRotationCount = (log.logRotationCount ?? 0) + 1;
    }
  }

  finish(): ParsedMongodLog {
    if (!this.parsedAny) {
      throw new Error(
        "Not a recognized mongod.log: no structured JSON log lines found (MongoDB 4.4+ JSON format required).",
      );
    }
    if (this.skipped > 0) {
      this.warnings.push(`${this.skipped} non-JSON / unparsable line(s) skipped.`);
    }
    if (this.slowQueryLinesDropped > 0) {
      this.warnings.push(
        `${this.slowQueryLinesDropped} slow-query line(s) beyond the first ${this.maxSlowQueryLines} not retained for analysis.`,
      );
    }
    if (this.errorMsgCounts.size > 0) {
      this.log.topErrors = [...this.errorMsgCounts.entries()]
        .map(([msg, v]) => ({ msg, count: v.count, sample: v.sample }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 5);
    }
    if (this.host) this.log.hostname = this.host;
    if (this.driverCounts.size) {
      this.log.drivers = top(this.driverCounts, 20).map(([k, count]) => {
        const [name, version] = k.split("\u0000");
        return { name: name!, version: version ?? "", count };
      });
    }
    if (this.appCounts.size) this.log.appNames = top(this.appCounts, 10).map(([name, count]) => ({ name, count }));
    if (this.deprecationCounts.size) this.log.deprecations = top(this.deprecationCounts, 10).map(([msg, count]) => ({ msg, count }));
    if (this.collscanNs.size) this.log.collscanNamespaces = top(this.collscanNs, 10).map(([ns, count]) => ({ ns, count }));
    return { log: this.log, slowQueryLines: this.slowQueryLines, host: this.host };
  }
}

function bump(m: Map<string, number>, k: string): void {
  m.set(k, (m.get(k) ?? 0) + 1);
}
function top(m: Map<string, number>, n: number): Array<[string, number]> {
  return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

/** Parse a mongod.log held in memory as a string. */
export function parseMongodLog(raw: string): ParsedMongodLog {
  const acc = new MongodLogAccumulator();
  for (const line of raw.split(/\r?\n/)) acc.addLine(line);
  return acc.finish();
}

/**
 * Parse a mongod.log by STREAMING it from disk line-by-line (constant memory),
 * for large production logs that must not be read fully into a string.
 */
export async function parseMongodLogFile(path: string): Promise<ParsedMongodLog> {
  const { createReadStream } = await import("node:fs");
  const { createInterface } = await import("node:readline");
  const acc = new MongodLogAccumulator();
  const rl = createInterface({
    input: createReadStream(path, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) acc.addLine(line);
  return acc.finish();
}

/** Extract an ISO timestamp string from the log entry's `t` field. */
function isoTs(t: unknown): string | undefined {
  if (!t) return undefined;
  if (typeof t === "string") return t;
  if (typeof t === "object") {
    const d = (t as Record<string, unknown>)["$date"];
    if (typeof d === "string") return d;
  }
  return undefined;
}

function isStartup(msg: string, attr: Record<string, unknown>): boolean {
  // Canonical startup banner (id 4615611) + common variants.
  if (/MongoDB starting/i.test(msg)) return true;
  if (/Build Info/i.test(msg) && attr && "buildInfo" in attr) return true;
  return false;
}

function isUncleanShutdown(sev: string, msg: string): boolean {
  if (/Received signal/i.test(msg)) return true;
  if (/shutting down with code/i.test(msg)) return true;
  if (/terminating/i.test(msg) && (sev === "E" || sev === "F")) return true;
  if (/Fatal assertion/i.test(msg)) return true;
  return false;
}

function isStateChange(msg: string): boolean {
  return (
    /transition to (PRIMARY|SECONDARY|ROLLBACK|RECOVERING|STARTUP2)/i.test(msg) ||
    /replSetStepDown/i.test(msg) ||
    /Member is now in state/i.test(msg)
  );
}

function isAssertion(msg: string): boolean {
  return /assertion|invariant failure|fassert/i.test(msg);
}

function hostnameFrom(attr: Record<string, unknown>): string | undefined {
  // Startup lines may carry host in attr.host or attr.hostInfo.
  const h = attr["host"];
  if (typeof h === "string" && h) return h.split(":")[0];
  return undefined;
}

function versionFrom(attr: Record<string, unknown>): string | undefined {
  const bi = attr["buildInfo"];
  if (bi && typeof bi === "object") {
    const v = (bi as Record<string, unknown>)["version"];
    if (typeof v === "string") return v;
  }
  const v = attr["version"];
  return typeof v === "string" ? v : undefined;
}

/** A short, human-readable sample of an error line's attributes. */
function sampleOf(attr: Record<string, unknown>): string | undefined {
  if (!attr || Object.keys(attr).length === 0) return undefined;
  try {
    const s = JSON.stringify(attr);
    return s.length > 200 ? s.slice(0, 200) + "…" : s;
  } catch {
    return undefined;
  }
}

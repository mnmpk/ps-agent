import type { AnyBulkWriteOperation, Collection } from "mongodb";
import type { MetricPoint } from "../../core/types.js";
import type { MetricSeriesStore } from "../metricStore.js";
import { getMongoDb } from "./client.js";

interface MetricDoc {
  _id: string; // `${sourceId}|${processId||""}|${metric}|${ts}` — idempotent
  sourceId: string;
  processId?: string;
  metric: string;
  units: string;
  ts: Date;
  value: number;
  /** When the point was stored — retention is measured from this, not `ts`. */
  insertedAt?: Date;
}

const TTL_DAYS = Number(process.env.PS_AGENT_METRIC_TTL_DAYS ?? 95);

/**
 * MongoDB-backed metric series store. One document per data point, keyed by a
 * deterministic _id so repeated backfills are idempotent. A TTL index on
 * `insertedAt` bounds storage (default ~95 days after ingestion). Retention is
 * deliberately NOT keyed on the sample time `ts`: offline imports (FTDC) are
 * often months old, and a `ts` TTL would delete them as soon as they land.
 */
export class MongoMetricStore implements MetricSeriesStore {
  private indexed = false;

  private async coll(): Promise<Collection<MetricDoc>> {
    const db = await getMongoDb();
    const c = db.collection<MetricDoc>("metric_series");
    if (!this.indexed) {
      await c.createIndex({ sourceId: 1, metric: 1, processId: 1, ts: 1 });
      // Migrate: an earlier version put the TTL on `ts`, which purged imported
      // historical FTDC immediately. Drop it in favour of `insertedAt`.
      const existing = await c.indexes().catch(() => []);
      for (const ix of existing) {
        const keys = Object.keys(ix.key ?? {});
        if (ix.expireAfterSeconds != null && keys.length === 1 && keys[0] === "ts" && ix.name) {
          await c.dropIndex(ix.name).catch(() => undefined);
        }
      }
      await c.createIndex({ insertedAt: 1 }, { expireAfterSeconds: TTL_DAYS * 24 * 3600 });
      this.indexed = true;
    }
    return c;
  }

  async appendPoints(
    sourceId: string,
    processId: string | undefined,
    metric: string,
    units: string,
    points: MetricPoint[],
  ): Promise<number> {
    if (points.length === 0) return 0;
    const coll = await this.coll();
    const insertedAt = new Date();
    const ops: AnyBulkWriteOperation<MetricDoc>[] = points.map((p) => {
      const id = `${sourceId}|${processId ?? ""}|${metric}|${p.ts.getTime()}`;
      return {
        updateOne: {
          filter: { _id: id },
          update: {
            $setOnInsert: {
              _id: id,
              sourceId,
              processId,
              metric,
              units,
              ts: p.ts,
              value: p.value,
            },
            // Re-importing refreshes retention for points already stored.
            $set: { insertedAt },
          },
          upsert: true,
        },
      };
    });
    const res = await coll.bulkWrite(ops, { ordered: false });
    return res.upsertedCount ?? 0;
  }

  async getSeries(
    sourceId: string,
    metric: string,
    opts: { processId?: string; since?: Date } = {},
  ): Promise<MetricPoint[]> {
    const coll = await this.coll();
    const match: Record<string, unknown> = { sourceId, metric };
    if (opts.processId !== undefined) match.processId = opts.processId;
    if (opts.since) match.ts = { $gte: opts.since };

    // When no process specified, aggregate across processes taking max per ts
    // (busiest node). Otherwise return that process's points directly.
    const docs = await coll
      .aggregate<{ _id: Date; value: number }>([
        { $match: match },
        { $group: { _id: "$ts", value: { $max: "$value" } } },
        { $sort: { _id: 1 } },
      ])
      .toArray();
    return docs.map((d) => ({ ts: new Date(d._id), value: d.value }));
  }

  async listMetrics(sourceId: string): Promise<string[]> {
    const coll = await this.coll();
    return (await coll.distinct("metric", { sourceId })) as string[];
  }

  async latestTimestamp(sourceId: string): Promise<Date | null> {
    const coll = await this.coll();
    const doc = await coll
      .find({ sourceId }, { projection: { ts: 1 } })
      .sort({ ts: -1 })
      .limit(1)
      .next();
    return doc?.ts ? new Date(doc.ts) : null;
  }

  async listSeries(sourceId: string): Promise<Array<{ processId: string; metric: string; units: string }>> {
    const coll = await this.coll();
    const docs = await coll
      .aggregate<{ _id: { processId?: string; metric: string }; units?: string }>([
        { $match: { sourceId } },
        { $group: { _id: { processId: "$processId", metric: "$metric" }, units: { $first: "$units" } } },
      ])
      .toArray();
    return docs.map((d) => ({ processId: d._id.processId ?? "", metric: d._id.metric, units: d.units ?? "" }));
  }

  async removeSource(sourceId: string): Promise<void> {
    const coll = await this.coll();
    await coll.deleteMany({ sourceId });
  }
}

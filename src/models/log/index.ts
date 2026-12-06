import { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { Env, ResolutionLog } from "../../types";
import { clearBlockLogMarksFor } from "../../pipeline/cache";
import {
  LogCoreModel,
  GetLogsOptions
} from "./core";
import { LogAggregationModel } from "./aggregation";
import { LogRetentionModel, CleanupResult } from "./retention";
import {
  LogAnalyticsModel,
  ActionCountResult,
  TimeSeriesTrendPoint,
  DomainCountResult,
  ClientCountResult,
  DestinationCountResult,
  ISPCountResult,
  DashboardAnalyticsResult
} from "./analytics";

// Re-export sub-models, types, and utility functions
export * from "./core";
export * from "./aggregation";
export * from "./retention";
export * from "./analytics";

/**
 * Unified LogModel Facade providing backward-compatible access to
 * all log-related subsystems (core CRUD, aggregation, retention, analytics).
 */
export class LogModel {
  public readonly core: LogCoreModel;
  public readonly aggregation: LogAggregationModel;
  public readonly retention: LogRetentionModel;
  public readonly analytics: LogAnalyticsModel;

  constructor(private readonly db: D1Database, env?: Env) {
    this.core = new LogCoreModel(db, env);
    this.aggregation = new LogAggregationModel(db);
    this.retention = new LogRetentionModel(db, undefined, env);
    this.analytics = new LogAnalyticsModel(db, this.aggregation);
  }

  createInsertStatement(log: ResolutionLog): D1PreparedStatement {
    return this.core.createInsertStatement(log);
  }

  createUpstreamStatements(logs: ResolutionLog[]): D1PreparedStatement[] {
    return this.core.createUpstreamStatements(logs);
  }

  async insert(log: ResolutionLog): Promise<boolean> {
    return this.core.insert(log);
  }

  /** `windowed`: the caller already narrowed the range to one scan window, skip the active-hours shortcut. */
  async getLogs(profileId: string, options: GetLogsOptions, windowed = false): Promise<ResolutionLog[]> {
    return this.core.getLogs(profileId, options, windowed);
  }

  async getLog(profileId: string, logId: number, timestamp?: number): Promise<ResolutionLog | null> {
    return this.core.getLog(profileId, logId, timestamp);
  }

  async deleteByProfile(profileId: string, chunkSize?: number, yieldSleepMs?: number): Promise<boolean> {
    return this.core.deleteByProfile(profileId, chunkSize, yieldSleepMs);
  }

  async deleteByOwner(ownerId: string, chunkSize?: number, yieldSleepMs?: number): Promise<boolean> {
    return this.core.deleteByOwner(ownerId, chunkSize, yieldSleepMs);
  }

  async deleteLogsChunked(
    profileId: string,
    olderThanTimestamp?: number,
    chunkSize?: number,
    yieldSleepMs?: number
  ): Promise<number> {
    return this.core.deleteLogsChunked(profileId, olderThanTimestamp, chunkSize, yieldSleepMs);
  }

  async cleanup(profileId: string, olderThanTimestamp: number, maxRows?: number): Promise<number> {
    return this.core.cleanup(profileId, olderThanTimestamp, maxRows);
  }

  async cleanupGlobal(
    maxRetentionDays = 30,
    batchLimit = 1000,
    dailyBudget = 20000,
    capOptions: { maxLogsPerProfile?: number; chunkSize?: number; yieldSleepMs?: number } = {},
    roleOptions: { normalUserMaxDays?: number; adminMaxDays?: number } = {}
  ): Promise<CleanupResult> {
    const result = await this.retention.cleanupGlobal(maxRetentionDays, batchLimit, dailyBudget, capOptions, roleOptions);
    // A block mark is dropped only when the row it stands for is gone: marks logged before the
    // deletion cutoff of that profile. Newer marks still have their row, so they must not be re-logged.
    for (const [profileId, before] of Object.entries(result.clearBefore)) clearBlockLogMarksFor([profileId], before);
    return result;
  }

  async getLatestRollupHour(profileId: string): Promise<number | null> {
    return this.aggregation.getLatestRollupHour(profileId);
  }

  async getLatestClientRollupHour(profileId: string): Promise<number | null> {
    return this.aggregation.getLatestClientRollupHour(profileId);
  }

  async getLatestDestinationRollupHour(profileId: string): Promise<number | null> {
    return this.aggregation.getLatestDestinationRollupHour(profileId);
  }

  async aggregateHourlyRollups(sinceSec?: number, untilSec?: number, minDomainCount = 1): Promise<number> {
    return this.aggregation.aggregateHourlyRollups(sinceSec, untilSec, minDomainCount);
  }

  async getSummary(
    profileId: string,
    since: number,
    until: number,
    search?: string,
    accessPointId?: string,
    destCountry?: string,
    isp?: string,
    status?: string,
    exact?: boolean
  ): Promise<ActionCountResult[]> {
    return this.analytics.getSummary(profileId, since, until, search, accessPointId, destCountry, isp, status, exact);
  }

  async getTrend(
    profileId: string,
    since: number,
    until: number,
    interval: string,
    accessPointId?: string
  ): Promise<TimeSeriesTrendPoint[]> {
    return this.analytics.getTrend(profileId, since, until, interval, accessPointId);
  }

  async getTopAllowed(
    profileId: string,
    since: number,
    until: number,
    accessPointId?: string
  ): Promise<DomainCountResult[]> {
    return this.analytics.getTopAllowed(profileId, since, until, accessPointId);
  }

  async getTopBlocked(
    profileId: string,
    since: number,
    until: number,
    accessPointId?: string
  ): Promise<DomainCountResult[]> {
    return this.analytics.getTopBlocked(profileId, since, until, accessPointId);
  }

  async getClients(
    profileId: string,
    since: number,
    until: number,
    accessPointId?: string
  ): Promise<ClientCountResult[]> {
    return this.analytics.getClients(profileId, since, until, accessPointId);
  }

  async getDestinations(
    profileId: string,
    since: number,
    until: number,
    accessPointId?: string,
    limit = 250
  ): Promise<DestinationCountResult[]> {
    return this.analytics.getDestinations(profileId, since, until, accessPointId, limit);
  }

  async getISPByCountry(
    profileId: string,
    countryCode: string | undefined,
    since: number,
    until: number,
    accessPointId?: string,
    limit = 250
  ): Promise<ISPCountResult[]> {
    return this.analytics.getISPByCountry(profileId, countryCode, since, until, accessPointId, limit);
  }

  async getAnalytics(
    profileId: string,
    since: number,
    until: number,
    interval: string,
    accessPointId?: string
  ): Promise<DashboardAnalyticsResult> {
    return this.analytics.getAnalytics(profileId, since, until, interval, accessPointId);
  }
}


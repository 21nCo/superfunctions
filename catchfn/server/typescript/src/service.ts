import type { Adapter } from '@superfunctions/db';
import type { BugReportEvent } from './types.js';

export const DEFAULT_REPORT_TABLE = 'catchfn_bugs';

export interface CatchFnServiceConfig {
  db: Adapter;
  tableName?: string;
}

/** Some drivers return BIGINT columns as bigint or text; reports carry them as numbers. */
function toReport(row: BugReportEvent & { receivedAt?: number }): BugReportEvent {
  const report = { ...row };
  for (const field of ['timestamp', 'receivedAt'] as const) {
    if (report[field] != null) report[field] = Number(report[field]);
  }
  return report;
}

export class CatchFnService {
  private tableName: string;
  private db: Adapter;

  constructor(config: CatchFnServiceConfig) {
    this.db = config.db;
    this.tableName = config.tableName || DEFAULT_REPORT_TABLE;
  }

  async createBug(report: BugReportEvent): Promise<BugReportEvent> {
    // In a real implementation, we would probably separate the ID generation
    // and validation here, but we trust the client for now or overwrite the ID
    const bug = {
      ...report,
      receivedAt: Date.now(),
    };

    await this.db.create({
      model: this.tableName,
      data: bug,
    });
    return bug;
  }

  async getBug(id: string): Promise<BugReportEvent | null> {
    const row = await this.db.findOne<BugReportEvent>({
      model: this.tableName,
      where: [{ field: 'id', operator: 'eq', value: id }],
    });
    return row && toReport(row);
  }

  async listBugs(limit = 50, offset = 0): Promise<BugReportEvent[]> {
    const rows = await this.db.findMany<BugReportEvent>({
      model: this.tableName,
      where: [],
      orderBy: [{ field: 'timestamp', direction: 'desc' }],
      limit,
      offset,
    });
    return rows.map(toReport);
  }
}

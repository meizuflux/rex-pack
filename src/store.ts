// Job metadata in one local SQLite file. node:sqlite is release candidate, so all access stays here.
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { z } from "zod";
import { Failure } from "./host/session.ts";

export const JobStatus = z.enum([
  "launching", // pane being opened
  "running", // prompt sent, turn in progress
  "blocked", // waiting on a person (permission, question, startup dialog)
  "waiting", // the host is waiting out a usage limit and resumes the turn by itself
  "done", // turn finished and result file present
  "no_result", // turn finished but the worker wrote no result file
  "error", // agent reported an error, or the driver failed
  "exited", // the agent process is gone
  "cancelled",
]);
export type JobStatus = z.infer<typeof JobStatus>;

export const Job = z.object({
  id: z.string(),
  parent_block: z.string(),
  block_id: z.string().nullable(),
  provider: z.string(), // the worker kind rex-pack drove (claude, codex, agy, grok, opencode, muse)
  // the model passed to the CLI, or "cli-default"; for host jobs, wait replaces it with the model the provider reported serving
  model: z.string(),
  label: z.string(),
  workdir: z.string(),
  job_dir: z.string(),
  status: JobStatus,
  detail: z.string().nullable(),
  created_at: z.string(),
  sent_at: z.string().nullable(),
  finished_at: z.string().nullable(),
  transport: z.enum(["pane", "host"]).default("pane"),
  turn: z.int().positive().nullable().default(null),
  command_id: z.string().nullable().default(null),
  pending_command_id: z.string().nullable().default(null),
  event_seq: z.int().nonnegative().default(0),
  failure: Failure.nullable().default(null),
  // Set when rex-pack made a worktree for the job (workdir is then that worktree).
  origin_dir: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  base_commit: z.string().nullable().default(null),
  // Requested at launch. speed and speed_note are what the provider reported for the current turn.
  effort: z.string().nullable().default(null),
  requested_speed: z.string().nullable().default(null),
  speed: z.string().nullable().default(null),
  speed_note: z.string().nullable().default(null),
  // When a deliberate stop (cancel or full cleanup) was requested; mirrors the private stop record.
  cancel_requested_at: z.string().nullable().default(null),
  // The worker name given at launch (e.g. opus, a config alias), to resolve it again for a retry.
  worker_name: z.string().nullable().default(null),
  // The provider's own session or thread ID, to resume the conversation.
  native_session_id: z.string().nullable().default(null),
  // Retry settings resolved at launch. Null (older rows) means the default, true.
  retry_usage_limits: z.boolean().nullable().default(null),
  retry_after_interruption: z.boolean().nullable().default(null),
  // The host epoch whose observation produced this row state; fences writers from an older epoch.
  host_epoch: z.int().positive().nullable().default(null),
  // While waiting: when the usage limit resets (ISO 8601), and why the job waits ("usage_limit").
  reset_at: z.string().nullable().default(null),
  wait_reason: z.string().nullable().default(null),
  // Why the turn stopped without finishing: host_stopped, provider_exited, machine_restarted, pane_closed.
  interruption_reason: z.string().nullable().default(null),
  // Set when rex-pack could not tell what became of the work, so nothing resumes or closes it by itself.
  held_for_inspection: z.boolean().default(false),
  // The parent's durable identity (REX_PACK_PARENT_ID, else REX_SESSION), so a parent that comes
  // back in a new pane can still find and recover its children.
  parent_identity: z.string().nullable().default(null),
  // The job whose pane launched this one, resolved once at launch: a stable reference that survives
  // the parent's pane being cleaned up or replaced.
  parent_job_id: z.string().nullable().default(null),
});
export type Job = z.infer<typeof Job>;

const ADDED_COLUMNS = {
  origin_dir: "TEXT",
  branch: "TEXT",
  base_commit: "TEXT",
  transport: "TEXT NOT NULL DEFAULT 'pane'",
  turn: "INTEGER",
  command_id: "TEXT",
  pending_command_id: "TEXT",
  event_seq: "INTEGER NOT NULL DEFAULT 0",
  failure: "TEXT",
  effort: "TEXT",
  requested_speed: "TEXT",
  speed: "TEXT",
  speed_note: "TEXT",
  cancel_requested_at: "TEXT",
  worker_name: "TEXT",
  native_session_id: "TEXT",
  retry_usage_limits: "INTEGER",
  retry_after_interruption: "INTEGER",
  host_epoch: "INTEGER",
  reset_at: "TEXT",
  wait_reason: "TEXT",
  interruption_reason: "TEXT",
  held_for_inspection: "INTEGER",
  parent_identity: "TEXT",
  parent_job_id: "TEXT",
} as const;

const BOOLEAN_COLUMNS = ["retry_usage_limits", "retry_after_interruption", "held_for_inspection"] as const;

type JobFields = Partial<Omit<Job, "id">>;
interface UpdateGuard {
  turn: Job["turn"];
  maxSeq: number;
  statuses?: readonly JobStatus[];
  pendingCommandId?: string | null;
  /** The host epoch the caller observed. The update applies only if the row has no newer epoch. */
  hostEpoch?: number | null;
}

const sqlBoolean = (value: boolean | null | undefined) => (value === undefined ? {} : { value: value === null ? null : value ? 1 : 0 });

function encodeFields(fields: JobFields) {
  const { failure, retry_usage_limits, retry_after_interruption, held_for_inspection, ...rest } = fields;
  const usage = sqlBoolean(retry_usage_limits);
  const interruption = sqlBoolean(retry_after_interruption);
  const held = sqlBoolean(held_for_inspection);
  return {
    ...rest,
    ...(failure !== undefined ? { failure: failure === null ? null : JSON.stringify(failure) } : {}),
    ...("value" in usage ? { retry_usage_limits: usage.value } : {}),
    ...("value" in interruption ? { retry_after_interruption: interruption.value } : {}),
    ...("value" in held ? { held_for_inspection: held.value } : {}),
  };
}

function decodeJob(row: Record<string, unknown>): Job {
  const decoded: Record<string, unknown> = { ...row, failure: typeof row.failure === "string" ? JSON.parse(row.failure) : row.failure };
  for (const col of BOOLEAN_COLUMNS) {
    const value = row[col];
    if (typeof value === "number" || typeof value === "bigint") decoded[col] = Number(value) !== 0;
  }
  // Rows from before the column, or written with NULL, are not held.
  if (decoded.held_for_inspection === null) decoded.held_for_inspection = false;
  return Job.parse(decoded);
}

export class Store {
  private db: DatabaseSync;

  /**
   * Read-only: no journal-mode change, no table creation or migration. For previews. SQLite still
   * creates empty -shm and -wal sidecar files for a WAL database that no other process has open,
   * because a WAL reader needs the shared-memory index. Avoiding that would take immutable=1 (which
   * ignores the WAL and can miss rows) or exclusive locking (which blocks other rex-pack commands).
   */
  static readOnly(path: string): Store {
    const store = Object.create(Store.prototype) as Store;
    store.db = new DatabaseSync(path, { readOnly: true, timeout: 5000 });
    return store;
  }

  constructor(path: string) {
    // busy_timeout first: parallel `rex-pack launch` processes open the file at the same moment.
    this.db = new DatabaseSync(path, { timeout: 5000 });
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        parent_block TEXT NOT NULL,
        block_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        label TEXT NOT NULL,
        workdir TEXT NOT NULL,
        job_dir TEXT NOT NULL,
        status TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT,
        finished_at TEXT
      );
    `);
    // Lock before reading the columns so concurrent openers cannot migrate the same column.
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const have = new Set(this.db.prepare("PRAGMA table_info(jobs)").all().map((col) => col.name));
      for (const [col, definition] of Object.entries(ADDED_COLUMNS)) {
        if (!have.has(col)) this.db.exec(`ALTER TABLE jobs ADD COLUMN ${col} ${definition}`);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      this.db.close();
      throw error;
    }
  }

  insert(job: Job): void {
    this.db
      .prepare(
        `INSERT INTO jobs (id, parent_block, block_id, provider, model, label, workdir, job_dir, status, detail, created_at, sent_at, finished_at,
                           origin_dir, branch, base_commit, transport, turn, command_id, pending_command_id, event_seq, failure,
                           effort, requested_speed, speed, speed_note, cancel_requested_at,
                           worker_name, native_session_id, retry_usage_limits, retry_after_interruption, host_epoch,
                           reset_at, wait_reason, interruption_reason, held_for_inspection, parent_identity, parent_job_id)
         VALUES (:id, :parent_block, :block_id, :provider, :model, :label, :workdir, :job_dir, :status, :detail, :created_at, :sent_at, :finished_at,
                 :origin_dir, :branch, :base_commit, :transport, :turn, :command_id, :pending_command_id, :event_seq, :failure,
                 :effort, :requested_speed, :speed, :speed_note, :cancel_requested_at,
                 :worker_name, :native_session_id, :retry_usage_limits, :retry_after_interruption, :host_epoch,
                 :reset_at, :wait_reason, :interruption_reason, :held_for_inspection, :parent_identity, :parent_job_id)`,
      )
      .run({
        worker_name: null, native_session_id: null, retry_usage_limits: null, retry_after_interruption: null, host_epoch: null,
        reset_at: null, wait_reason: null, interruption_reason: null, held_for_inspection: 0, parent_identity: null, parent_job_id: null,
        ...encodeFields(job), id: job.id,
      });
  }

  update(id: string, fields: JobFields): Job {
    return this.updateWhere(id, fields, "", []);
  }

  /** Compare against the current row in the UPDATE so a stale observation cannot win a race. */
  updateIf(id: string, { turn, maxSeq, statuses, pendingCommandId, hostEpoch }: UpdateGuard, fields: JobFields): Job {
    const statusGuard = statuses ? ` AND status IN (${statuses.map(() => "?").join(", ")})` : "";
    const pendingGuard = pendingCommandId === undefined ? "" : " AND pending_command_id IS ?";
    // A writer that observed epoch N never overwrites a row a newer epoch already wrote. A writer with
    // no epoch (null) only matches rows that have none either.
    const epochGuard = hostEpoch === undefined ? ""
      : hostEpoch === null ? " AND host_epoch IS NULL"
      : " AND (host_epoch IS NULL OR host_epoch <= ?)";
    return this.updateWhere(id, fields,
      ` AND turn IS ? AND event_seq <= ? AND status != 'cancelled'${statusGuard}${pendingGuard}${epochGuard}`,
      [turn, maxSeq, ...(statuses ?? []), ...(pendingCommandId === undefined ? [] : [pendingCommandId]),
        ...(hostEpoch === undefined || hostEpoch === null ? [] : [hostEpoch])],
    );
  }

  private updateWhere(id: string, fields: JobFields, condition: string, params: SQLInputValue[]): Job {
    const entries = Object.entries(encodeFields(fields));
    if (entries.length) {
      const set = entries.map(([key]) => `${key} = ?`).join(", ");
      this.db.prepare(`UPDATE jobs SET ${set} WHERE id = ?${condition}`)
        .run(...entries.map(([, value]) => value), id, ...params);
    }
    return this.get(id);
  }

  get(id: string): Job {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id);
    if (!row) throw new Error(`no job ${id}`);
    return decodeJob(row);
  }

  list(parentBlock?: string): Job[] {
    const rows = parentBlock
      ? this.db.prepare(`SELECT * FROM jobs WHERE parent_block = ? ORDER BY created_at`).all(parentBlock)
      : this.db.prepare(`SELECT * FROM jobs ORDER BY created_at`).all();
    return rows.map(decodeJob);
  }

  /** The row exactly as stored, to delete it later only if no column has changed. */
  snapshot(id: string): Record<string, SQLInputValue> | null {
    return (this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as Record<string, SQLInputValue> | undefined) ?? null;
  }

  static decode(row: Record<string, unknown>): Job {
    return decodeJob(row);
  }

  /** Delete the row only if every column still matches the snapshot. Returns whether it did. */
  deleteIfUnchanged(snapshot: Record<string, SQLInputValue>): boolean {
    const columns = Object.keys(snapshot);
    if (!columns.every((col) => /^[a-z_]+$/.test(col))) throw new Error("unexpected column name");
    const { changes } = this.db.prepare(`DELETE FROM jobs WHERE ${columns.map((col) => `${col} IS ?`).join(" AND ")}`)
      .run(...columns.map((col) => snapshot[col] ?? null));
    return Number(changes) === 1;
  }

  /**
   * Rebuild the file so deleted rows give back disk space, then fold the WAL into it. Returns false
   * when a reader kept the checkpoint from finishing, so some space comes back only on a later run.
   */
  vacuum(): boolean {
    this.db.exec("VACUUM");
    const result = this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
    return Number(result?.busy ?? 1) === 0;
  }

  close(): void {
    this.db.close();
  }
}

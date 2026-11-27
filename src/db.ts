import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import type {
  ActivityEvent,
  Application,
  AutoApplyRecord,
  Contact,
  Email,
  JobRecord,
  Reply,
  Settings,
  TailoredResume
} from './types.ts'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const DATA_DIR = process.env.JOB_FINDER_DATA_DIR ?? join(ROOT, 'data')

/**
 * Every collection is a table of (id, job_id, status, created_at, data JSON):
 * the columns are for filtering, the JSON is the record.
 */
const TABLES = ['jobs', 'resumes', 'applications', 'contacts', 'emails', 'replies', 'events', 'autoapply'] as const
type Table = (typeof TABLES)[number]

let db: DatabaseSync | null = null

export function database(): DatabaseSync {
  if (db) return db
  mkdirSync(DATA_DIR, { recursive: true })
  db = new DatabaseSync(process.env.JOB_FINDER_DB ?? join(DATA_DIR, 'job-finder.db'))
  db.exec('PRAGMA journal_mode = WAL')
  for (const t of TABLES) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${t} (
      id TEXT PRIMARY KEY, job_id TEXT, status TEXT, created_at INTEGER NOT NULL, data TEXT NOT NULL)`)
    db.exec(`CREATE INDEX IF NOT EXISTS ${t}_job ON ${t}(job_id)`)
    db.exec(`CREATE INDEX IF NOT EXISTS ${t}_status ON ${t}(status)`)
  }
  db.exec('CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  // One row per vacancy identity, so two listings of the same job cannot both be auto-applied.
  db.exec('CREATE TABLE IF NOT EXISTS autoapply_keys (key TEXT PRIMARY KEY, job_id TEXT NOT NULL)')
  // Status renamed in the second auto-apply version.
  db.exec(`UPDATE autoapply SET status = 'manual_review', data = json_set(data, '$.status', 'manual_review') WHERE status = 'needs_manual_review'`)
  return db
}

/** Closes the database (tests use a fresh one per file). */
export function closeDatabase(): void {
  db?.close()
  db = null
}

export const newId = (): string => randomUUID()

interface Meta<T> {
  jobId: (r: T) => string | null
  status: (r: T) => string | null
  createdAt: (r: T) => number
}

export class Collection<T extends { id: string }> {
  constructor(
    private readonly table: Table,
    private readonly meta: Meta<T>
  ) {}

  put(record: T): T {
    database()
      .prepare(`INSERT INTO ${this.table} (id, job_id, status, created_at, data) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET job_id = excluded.job_id, status = excluded.status, data = excluded.data`)
      .run(record.id, this.meta.jobId(record), this.meta.status(record), this.meta.createdAt(record), JSON.stringify(record))
    return record
  }

  /** Inserts only if the id is new; false if it already exists. */
  insertIfAbsent(record: T): boolean {
    const result = database()
      .prepare(`INSERT INTO ${this.table} (id, job_id, status, created_at, data) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(record.id, this.meta.jobId(record), this.meta.status(record), this.meta.createdAt(record), JSON.stringify(record))
    return result.changes > 0
  }

  /**
   * Atomically moves a record to `to` if its status is one of `from`. Returns
   * false if another run got there first.
   */
  transition(id: string, from: string[], to: string): boolean {
    const result = database()
      .prepare(`UPDATE ${this.table} SET status = ?, data = json_set(data, '$.status', ?) WHERE id = ? AND status IN (${from.map(() => '?').join(',')})`)
      .run(to, to, id, ...from)
    return result.changes > 0
  }

  get(id: string): T | null {
    const row = database().prepare(`SELECT data FROM ${this.table} WHERE id = ?`).get(id) as { data: string } | undefined
    return row ? (JSON.parse(row.data) as T) : null
  }

  /** Newest first. */
  list(filter: { jobId?: string; status?: string | string[] } = {}, limit = 5000): T[] {
    const where: string[] = []
    const args: (string | number)[] = []
    if (filter.jobId !== undefined) {
      where.push('job_id = ?')
      args.push(filter.jobId)
    }
    if (filter.status !== undefined) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status]
      where.push(`status IN (${statuses.map(() => '?').join(',')})`)
      args.push(...statuses)
    }
    const sql = `SELECT data FROM ${this.table} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`
    return (database().prepare(sql).all(...args, limit) as { data: string }[]).map((r) => JSON.parse(r.data) as T)
  }

  update(id: string, patch: Partial<T>): T {
    const current = this.get(id)
    if (!current) throw new NotFoundError(`${this.table.slice(0, -1)} not found`)
    return this.put({ ...current, ...patch })
  }

  delete(id: string): void {
    database().prepare(`DELETE FROM ${this.table} WHERE id = ?`).run(id)
  }

  countByStatus(): Record<string, number> {
    const rows = database().prepare(`SELECT status, COUNT(*) AS n FROM ${this.table} GROUP BY status`).all() as { status: string; n: number }[]
    return Object.fromEntries(rows.map((r) => [r.status, r.n]))
  }
}

export class NotFoundError extends Error {}

export const jobs = new Collection<JobRecord>('jobs', { jobId: (r) => r.id, status: (r) => r.status, createdAt: (r) => r.foundAt })
export const resumes = new Collection<TailoredResume>('resumes', { jobId: (r) => r.jobId, status: () => null, createdAt: (r) => r.createdAt })
export const applications = new Collection<Application>('applications', { jobId: (r) => r.jobId, status: (r) => r.status, createdAt: (r) => r.createdAt })
export const contacts = new Collection<Contact>('contacts', { jobId: (r) => r.jobId, status: (r) => r.source, createdAt: (r) => r.createdAt })
export const emails = new Collection<Email>('emails', { jobId: (r) => r.applicationId, status: (r) => r.status, createdAt: (r) => r.createdAt })
export const replies = new Collection<Reply>('replies', { jobId: (r) => r.applicationId, status: (r) => r.category, createdAt: (r) => r.receivedAt })
export const autoApplies = new Collection<AutoApplyRecord>('autoapply', { jobId: (r) => r.jobId, status: (r) => r.status, createdAt: (r) => r.createdAt })
export const events = new Collection<ActivityEvent>('events', { jobId: (r) => r.applicationId ?? r.jobId, status: (r) => r.type, createdAt: (r) => r.at })

export function kvGet<T>(key: string, fallback: T): T {
  const row = database().prepare('SELECT value FROM kv WHERE key = ?').get(key) as { value: string } | undefined
  return row ? (JSON.parse(row.value) as T) : fallback
}

export function kvSet(key: string, value: unknown): void {
  database().prepare('INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
}

/**
 * Reserves vacancy identities for a job. Returns the job that already holds
 * one of them, or null when all are now reserved for `jobId`.
 */
export function reserveKeys(jobId: string, keys: string[]): string | null {
  return transaction(() => {
    const d = database()
    for (const key of keys) {
      const row = d.prepare('SELECT job_id FROM autoapply_keys WHERE key = ?').get(key) as { job_id: string } | undefined
      if (row && row.job_id !== jobId) return row.job_id
    }
    const insert = d.prepare('INSERT INTO autoapply_keys (key, job_id) VALUES (?, ?) ON CONFLICT(key) DO NOTHING')
    for (const key of keys) insert.run(key, jobId)
    return null
  })
}

/** Runs `fn` in one write transaction, so checks and updates inside it cannot interleave with another process. */
export function transaction<T>(fn: () => T): T {
  const d = database()
  d.exec('BEGIN IMMEDIATE')
  try {
    const out = fn()
    d.exec('COMMIT')
    return out
  } catch (err) {
    d.exec('ROLLBACK')
    throw err
  }
}

/** Appends to the activity log (shown on the dashboard and per application). */
export function logEvent(type: string, detail: string, ref: { applicationId?: string | null; jobId?: string | null } = {}): ActivityEvent {
  return events.put({ id: newId(), at: Date.now(), applicationId: ref.applicationId ?? null, jobId: ref.jobId ?? null, type, detail })
}

export const DEFAULT_SETTINGS: Settings = {
  paused: false,
  search: { enabled: true, intervalHours: 6, roles: ['sde', 'frontend', 'backend', 'fullstack'], location: 'india+remote', hours: 24, includeSenior: false },
  automation: {
    analyzeMinScore: 50,
    tailorMinScore: 65,
    queueApplicationMinScore: 65,
    maxTailorsPerDay: 10,
    outreach: 'approve',
    followups: 'approve',
    followupDays: [5, 12],
    dailyEmailLimit: 15
  },
  autoApply: {
    enabled: true,
    dryRun: false,
    switchedAt: null,
    minAtsScore: 40,
    maxApplicationsPerDay: 20,
    jobMaxAgeHours: 24,
    locationPreference: 'india',
    allowIndiaOnsite: true,
    allowIndiaHybrid: true,
    allowIndiaRemote: true,
    allowWorldwideRemoteOpenToIndia: true,
    autoSubmitSupportedForms: true,
    requireApplicationApproval: false,
    maxApplicationsPerCompanyPerDay: 1,
    captureSubmissionProof: true,
    applicantDetailsApproved: false,
    platforms: { Greenhouse: true, Lever: true, Ashby: true },
    excludedCompanies: [],
    activeHours: { start: 0, end: 0 },
    answers: [],
    requireVerifiedAtsScore: true,
    requireVerifiedResume: true,
    requireMandatoryQualifications: true,
    skipUnansweredCustomQuestions: true,
    stopOnCaptcha: true,
    stopOnMfa: true,
    preventDuplicates: true,
    requireSubmissionConfirmation: true,
    respectGlobalPause: true
  },
  applicant: {
    firstName: '', lastName: '', email: '', phone: '', location: '', linkedin: '', github: '', portfolio: '',
    currentCompany: '', noticePeriod: '', currentCtc: '', expectedCtc: ''
  },
  email: { fromName: '', signature: '' }
}

export function getSettings(): Settings {
  const stored = kvGet<Partial<Settings>>('settings', {})
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    search: { ...DEFAULT_SETTINGS.search, ...stored.search },
    automation: { ...DEFAULT_SETTINGS.automation, ...stored.automation },
    autoApply: migrateAutoApply(stored.autoApply),
    applicant: { ...DEFAULT_SETTINGS.applicant, ...stored.applicant },
    email: { ...DEFAULT_SETTINGS.email, ...stored.email }
  }
}

/** Settings saved by the first auto-apply version used other names. */
function migrateAutoApply(stored: (Partial<Settings['autoApply']> & { mode?: string; captureProof?: boolean; maxApplicationsPerCompany?: number }) | undefined): Settings['autoApply'] {
  // Dropped: the first versions' "above 90" threshold and original-resume fallback.
  const legacy = { ...stored } as Record<string, unknown>
  for (const k of ['mode', 'minAtsScoreExclusive', 'useOriginalResumeOnTailoringFailure']) delete legacy[k]
  const { captureProof, maxApplicationsPerCompany, ...rest } = legacy as typeof stored & { captureProof?: boolean; maxApplicationsPerCompany?: number }
  // On/off and dry run are kept only if you switched them yourself; otherwise the defaults (on, live) apply.
  if (!rest.switchedAt) {
    delete rest.enabled
    delete rest.dryRun
  }
  return {
    ...DEFAULT_SETTINGS.autoApply,
    ...(captureProof !== undefined ? { captureSubmissionProof: captureProof } : {}),
    ...(maxApplicationsPerCompany !== undefined ? { maxApplicationsPerCompanyPerDay: maxApplicationsPerCompany } : {}),
    ...rest,
    platforms: { ...DEFAULT_SETTINGS.autoApply.platforms, ...rest.platforms }
  }
}

export function saveSettings(settings: Settings): Settings {
  kvSet('settings', settings)
  return settings
}

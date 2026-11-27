import { aiAvailable } from './ai.ts'
import { jobs, resumes } from './db.ts'
import { tailor } from './engine.ts'
import { loadResume, type StoredResume } from './finder.ts'
import { validResumeFile, verifyTailored } from './resume-check.ts'
import type { TailoredResume } from './types.ts'

/**
 * Job-specific resumes, made in the background and shared by manual
 * applications and auto-apply. A tailored resume is "current" when it was
 * made from your current resume upload and passes the factual check; opening
 * an application again reuses it. A new upload makes older versions outdated
 * (they are kept, not deleted) and the next request makes a new one. Only one
 * generation per job runs at a time.
 */

export type TailoringState =
  /** A verified tailored resume for your current resume is ready. */
  | 'ready'
  | 'generating'
  /** Made from an earlier upload of your resume. */
  | 'outdated'
  | 'failed'
  /** Cannot be made: no AI key, or no resume prepared for tailoring. */
  | 'unavailable'
  | 'none'

export interface TailoringStatus {
  jobId: string
  state: TailoringState
  /** The current verified version, or the latest one when outdated or failed. */
  resume: TailoredResume | null
  error: string | null
  startedAt: number | null
}

const running = new Map<string, { promise: Promise<TailoredResume>; startedAt: number }>()
/** Last failure per job, for the resume version it happened with. */
const failures = new Map<string, { error: string; version: number }>()

/** The version a tailored resume was made from (older records: by date). */
const versionOf = (t: TailoredResume, stored: StoredResume): number | null => t.sourceVersion ?? (t.createdAt >= stored.uploadedAt ? stored.uploadedAt : null)

/** Why a tailored resume cannot be used now, or null if it can. */
function problemWith(t: TailoredResume, stored: StoredResume): string | null {
  if (versionOf(t, stored) !== stored.uploadedAt) return 'outdated'
  if (t.verified === false) return `The tailored resume failed the factual check: it ${t.verifyProblem ?? 'differs from your resume'}`
  const issue = stored.master ? verifyTailored(stored.master, t.resume) : null
  if (issue) return `The tailored resume failed the factual check: it ${issue}`
  if (![t.files.pdf, t.files.docx].some(validResumeFile)) return 'The tailored resume files are missing or unreadable'
  return null
}

/** The verified tailored resume for this job and your current resume, if there is one. */
export function currentTailored(jobId: string): TailoredResume | null {
  const stored = loadResume()
  const id = jobs.get(jobId)?.resumeId
  const t = id ? resumes.get(id) : null
  return stored && t && !problemWith(t, stored) ? t : null
}

/** The latest tailored version for a job, whether or not it can be used. */
function latest(jobId: string): TailoredResume | null {
  return resumes.list({ jobId }, 1)[0] ?? null
}

function unavailableReason(stored: StoredResume | null): string | null {
  if (!stored) return 'Upload your resume first (Overview).'
  if (!aiAvailable()) return 'Tailoring needs OPENAI_API_KEY in .env.'
  if (!stored.master) return 'Your resume has not been prepared for tailoring. Upload it again (Overview → Replace resume).'
  return null
}

export function tailoringStatus(jobId: string): TailoringStatus {
  const base = { jobId, error: null, startedAt: null }
  const run = running.get(jobId)
  if (run) return { ...base, state: 'generating', resume: latest(jobId), startedAt: run.startedAt }
  const current = currentTailored(jobId)
  if (current) return { ...base, state: 'ready', resume: current }
  const stored = loadResume()
  const last = latest(jobId)
  const failure = failures.get(jobId)
  if (stored && failure && failure.version === stored.uploadedAt) return { ...base, state: 'failed', resume: last, error: failure.error }
  const problem = stored && last ? problemWith(last, stored) : null
  if (problem && problem !== 'outdated') return { ...base, state: 'failed', resume: last, error: problem }
  const reason = unavailableReason(stored)
  if (reason) return { ...base, state: 'unavailable', resume: last, error: reason }
  return { ...base, state: last ? 'outdated' : 'none', resume: last }
}

function start(jobId: string): void {
  const version = loadResume()!.uploadedAt
  failures.delete(jobId)
  const promise = tailor(jobId)
    .then((rec) => resumes.get(rec.resumeId!)!)
    .catch((err: Error) => {
      failures.set(jobId, { error: err.message, version })
      throw err
    })
    .finally(() => running.delete(jobId))
  promise.catch(() => undefined) // reported through tailoringStatus
  running.set(jobId, { promise, startedAt: Date.now() })
}

export interface EnsureOptions {
  /** Make a new version even if the current one is fine (Regenerate). */
  force?: boolean
  /** Try again after an earlier failure (opening an application does not, to avoid loops). */
  retryFailed?: boolean
}

/** Starts making the tailored resume in the background when needed, and returns the status. */
export function ensureTailored(jobId: string, opts: EnsureOptions = {}): TailoringStatus {
  if (running.has(jobId)) return tailoringStatus(jobId)
  const status = tailoringStatus(jobId)
  // Never start what cannot finish (no AI key, no prepared resume); the status keeps its own reason.
  if (status.state === 'unavailable' || unavailableReason(loadResume())) return status
  if (status.state === 'ready' && !opts.force) return status
  if (status.state === 'failed' && !opts.force && !opts.retryFailed) return status
  start(jobId)
  return tailoringStatus(jobId)
}

/** The verified tailored resume, made now if needed (waits for one already being made). */
export async function waitForTailored(jobId: string, opts: EnsureOptions = {}): Promise<TailoredResume> {
  const status = ensureTailored(jobId, opts)
  if (status.state === 'ready') return status.resume!
  const run = running.get(jobId)
  if (run) return run.promise
  throw new Error(status.error ?? 'No tailored resume could be made')
}

/** A tailored resume could not be used; you may choose your original resume instead. */
export class TailoringError extends Error {}

/**
 * The files to attach when you open an application form yourself: the
 * verified tailored resume, or your original only when you chose it.
 */
export async function resumeForAutofill(jobId: string, useOriginal: boolean): Promise<{ files: string[]; kind: 'tailored' | 'original'; resumeId: string | null }> {
  if (useOriginal) {
    const file = loadResume()?.file
    if (!validResumeFile(file)) throw new Error('Your original resume file is missing; upload it again (Overview → Replace resume).')
    return { files: [file], kind: 'original', resumeId: null }
  }
  let t: TailoredResume
  try {
    t = await waitForTailored(jobId)
  } catch (err) {
    throw new TailoringError((err as Error).message)
  }
  return { files: [t.files.pdf, t.files.docx].filter(validResumeFile), kind: 'tailored', resumeId: t.id }
}

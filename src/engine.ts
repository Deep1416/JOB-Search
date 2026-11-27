import { aiAvailable, rankWithAi } from './ai.ts'
import { autoApplyStep, evaluate, liveMode, recoverAutoApply } from './auto-apply.ts'
import { analyzeJob, masterToText } from './ats.ts'
import { findContacts } from './contacts.ts'
import { applications, contacts, emails, getSettings, jobs, kvGet, kvSet, logEvent, newId, NotFoundError, resumes } from './db.ts'
import { collect, loadResume, type StoredResume } from './finder.ts'
import { filterAndScore, matchesLocation } from './match.ts'
import { mailConfigured } from './mailer.ts'
import { checkReplies, draftOutreach, scheduleFollowups, sendEmail } from './outreach.ts'
import { validResumeFile, verifyTailored } from './resume-check.ts'
import { tailorResume } from './tailor.ts'
import { waitForTailored } from './tailoring.ts'
import type { Application, JobRecord, SearchResult } from './types.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const TICK_MS = 5 * 60_000
const REPLY_CHECK_MS = 15 * 60_000
/** Gap between automatic sends, so outreach does not go out in a burst. */
const SEND_GAP_MS = 3 * 60_000

export interface EngineStatus {
  running: string | null
  lastDiscoveryAt: number | null
  nextDiscoveryAt: number | null
  lastError: string | null
}

let running: string | null = null
let lastError: string | null = null

export function engineStatus(): EngineStatus {
  const s = getSettings()
  const last = kvGet<number | null>('lastDiscoveryAt', null)
  return {
    running,
    lastDiscoveryAt: last,
    nextDiscoveryAt: s.search.enabled && !s.paused ? (last ?? 0) + s.search.intervalHours * HOUR : null,
    lastError
  }
}

export async function exclusive<T>(label: string, fn: () => Promise<T>): Promise<T> {
  if (running) throw new Error(`Busy: ${running}. Try again in a moment.`)
  running = label
  try {
    return await fn()
  } finally {
    running = null
  }
}

function requireResume(): StoredResume {
  const r = loadResume()
  if (!r) throw new Error('Upload your resume first.')
  return r
}

/** Searches every source and stores new matching jobs. */
export function runDiscovery(): Promise<SearchResult & { added: number }> {
  return exclusive('searching for jobs', async () => {
    const resume = requireResume()
    const s = getSettings()
    const opts = { ...s.search, useAi: false }
    const { jobs: raw, sources } = await collect(opts)
    let scored = filterAndScore(raw, resume.profile, opts, (id) => !jobs.get(id))
    if (aiAvailable()) {
      try {
        scored = await rankWithAi(resume.text, resume.profile, scored)
      } catch (err) {
        logEvent('error', `AI ranking failed: ${(err as Error).message}`)
      }
    }
    let added = 0
    for (const job of scored) {
      const existing = jobs.get(job.id)
      if (existing) {
        jobs.put({ ...existing, job: { ...job, isNew: false } })
      } else {
        jobs.put({ id: job.id, job, status: 'new', foundAt: Date.now(), analysis: null, resumeId: null })
        added++
      }
    }
    kvSet('lastDiscoveryAt', Date.now())
    logEvent('discovery', `Scanned ${raw.length} listings, ${scored.length} matched, ${added} new`)
    return { jobs: scored, sources, scanned: raw.length, aiRanked: scored.some((j) => j.ai), searchedAt: Date.now(), added }
  })
}

export async function analyze(jobId: string): Promise<JobRecord> {
  const rec = jobs.get(jobId)
  if (!rec) throw new NotFoundError('job not found')
  const resume = requireResume()
  const text = resume.master ? masterToText(resume.master) : resume.text
  const analysis = await analyzeJob(rec.job, text)
  logEvent('analyzed', `${rec.job.title} at ${rec.job.company}: ATS match ${analysis.atsScore}%`, { jobId })
  return jobs.put({ ...rec, analysis })
}

export async function tailor(jobId: string): Promise<JobRecord> {
  const resume = requireResume()
  if (!resume.master) throw new Error(aiAvailable() ? 'Your resume is still being prepared for tailoring. Re-upload it.' : 'Set OPENAI_API_KEY in .env to generate tailored resumes.')
  let rec = jobs.get(jobId)
  if (!rec) throw new NotFoundError('job not found')
  if (!rec.analysis?.ai) rec = await analyze(jobId)
  const generated = await tailorResume(resume.master, rec.job, rec.analysis!)
  // Checked again against the original before anything can use it.
  const problem = verifyTailored(resume.master, generated.resume) ?? ([generated.files.pdf, generated.files.docx].some(validResumeFile) ? null : 'has no readable PDF or DOCX file')
  const tailored = resumes.put({ ...generated, sourceVersion: resume.uploadedAt, verified: !problem, verifyProblem: problem })
  if (problem) {
    logEvent('error', `Tailored resume for ${rec.job.title} at ${rec.job.company} not used: it ${problem}`, { jobId })
    throw new Error(`The tailored resume failed the factual check: it ${problem}`)
  }
  kvSet('tailorLog', [...kvGet<number[]>('tailorLog', []).filter((t) => t > Date.now() - DAY), Date.now()])
  logEvent('tailored', `Resume for ${rec.job.title} at ${rec.job.company}: ATS ${tailored.atsBefore}% → ${tailored.atsAfter}%`, { jobId })
  // Applications for this job switch to the newest resume.
  for (const app of applications.list({ jobId })) {
    if (app.status === 'pending_approval' || app.status === 'approved') applications.put({ ...app, resumeId: tailored.id })
  }
  return jobs.put({ ...rec, resumeId: tailored.id })
}

/** Creates an application for a job; it waits for approval unless `approved`. */
export function createApplication(jobId: string, approved: boolean): Application {
  const rec = jobs.get(jobId)
  if (!rec) throw new NotFoundError('job not found')
  const existing = applications.list({ jobId })[0]
  if (existing) return existing
  const now = Date.now()
  const app = applications.put({
    id: newId(),
    jobId,
    resumeId: rec.resumeId,
    status: approved ? 'approved' : 'pending_approval',
    createdAt: now,
    appliedAt: null,
    updatedAt: now,
    notes: ''
  })
  if (rec.status === 'new') jobs.put({ ...rec, status: 'shortlisted' })
  logEvent('application_created', `${rec.job.title} at ${rec.job.company}${approved ? '' : ' (waiting for approval)'}`, { applicationId: app.id, jobId })
  return app
}

/**
 * Automatic pipeline for new jobs: analyze, tailor, and queue for approval.
 * Jobs that auto-apply will submit skip the approval queue.
 */
export async function processNewJobs(): Promise<void> {
  const settings = getSettings()
  const s = settings.automation
  const resume = loadResume()
  if (!resume) return
  const tailoredToday = kvGet<number[]>('tailorLog', []).filter((t) => t > Date.now() - DAY).length
  let tailorBudget = Math.max(0, s.maxTailorsPerDay - tailoredToday)
  for (const rec of jobs.list({ status: 'new' }).sort((a, b) => b.job.score - a.job.score)) {
    if (getSettings().paused) return
    const score = rec.job.score
    try {
      // Auto-apply considers every fresh job in India or open to remote applicants, whatever its keyword score.
      const autoCandidate = settings.autoApply.enabled && aiAvailable() && Date.now() - rec.job.postedAt <= DAY && matchesLocation(rec.job, 'india+remote')
      if (!rec.analysis && (score >= s.analyzeMinScore || autoCandidate)) await analyze(rec.id)
      if (!rec.resumeId && score >= s.tailorMinScore && tailorBudget > 0 && resume.master) {
        await waitForTailored(rec.id)
        tailorBudget--
      }
      const current = jobs.get(rec.id) ?? rec
      if (score >= s.queueApplicationMinScore && !(liveMode(settings) && evaluate(current).eligible)) createApplication(rec.id, false)
    } catch (err) {
      logEvent('error', `Could not process ${rec.job.title} at ${rec.job.company}: ${(err as Error).message}`, { jobId: rec.id })
    }
  }
}

/**
 * For approved applications with no outreach yet: look for recruiter contacts
 * once, and draft an email to the most likely one (it waits for approval
 * unless outreach is set to automatic).
 */
async function draftOutreachForApproved(): Promise<void> {
  if (!mailConfigured()) return
  const searched = new Set(kvGet<string[]>('contactsSearched', []))
  const master = loadResume()?.master ?? null
  for (const app of applications.list({ status: ['approved', 'applied'] })) {
    if (getSettings().paused) return
    if (emails.list({ jobId: app.id }).some((e) => e.kind === 'outreach')) continue
    const rec = jobs.get(app.jobId)
    if (!rec) continue
    if (!searched.has(app.jobId)) {
      searched.add(app.jobId)
      kvSet('contactsSearched', [...searched].slice(-2000))
      await findContacts(rec.job).catch((err: Error) => logEvent('error', `Contact search failed: ${err.message}`, { jobId: app.jobId }))
    }
    const best = contacts
      .list({ jobId: app.jobId })
      .sort((a, b) => Number(b.title !== null) - Number(a.title !== null) || (b.confidence ?? 0) - (a.confidence ?? 0))[0]
    if (best) await draftOutreach(app, best, master).catch((err: Error) => logEvent('error', `Could not draft outreach: ${err.message}`, { applicationId: app.id }))
  }
}

async function sendApproved(): Promise<void> {
  const last = kvGet<number>('lastAutoSendAt', 0)
  if (Date.now() - last < SEND_GAP_MS) return
  const next = emails.list({ status: 'approved' }).sort((a, b) => a.createdAt - b.createdAt)[0]
  if (!next) return
  kvSet('lastAutoSendAt', Date.now())
  await sendEmail(next.id).catch((err: Error) => logEvent('error', err.message, { applicationId: next.applicationId }))
}

/** One scheduler step. Pausing stops everything except reading replies. */
export async function tick(): Promise<void> {
  if (running) return
  const s = getSettings()
  try {
    if (!s.paused) {
      const last = kvGet<number>('lastDiscoveryAt', 0)
      if (s.search.enabled && loadResume() && Date.now() - last >= s.search.intervalHours * HOUR) await runDiscovery()
      await exclusive('processing new jobs', processNewJobs)
      // Separate from the approval workflow: only for applications, never for emails.
      await exclusive('auto-applying', () => autoApplyStep())
      await draftOutreachForApproved()
      scheduleFollowups()
      await sendApproved()
    }
    if (Date.now() - kvGet<number>('lastReplyAttempt', 0) >= REPLY_CHECK_MS) {
      kvSet('lastReplyAttempt', Date.now())
      await checkReplies()
    }
    lastError = null
  } catch (err) {
    lastError = (err as Error).message
    logEvent('error', `Scheduler: ${lastError}`)
  }
}

let schedulerRunning = false

/** Starts the 5-minute cycle once per process; a second call does nothing. */
export function startScheduler(): () => void {
  if (schedulerRunning) return () => undefined
  schedulerRunning = true
  const recovered = recoverAutoApply()
  if (recovered) logEvent('auto_apply', `Recovered ${recovered} auto-apply job(s) interrupted by a restart`)
  const timer = setInterval(() => void tick(), TICK_MS)
  const first = setTimeout(() => void tick(), 5000)
  return () => {
    clearInterval(timer)
    clearTimeout(first)
    schedulerRunning = false
  }
}

export function resumeFor(jobId: string) {
  const rec = jobs.get(jobId)
  return rec?.resumeId ? resumes.get(rec.resumeId) : null
}

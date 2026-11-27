import { adapterFor, canonicalUrl } from './application-adapters/index.ts'
import { canAutoApply, checkEligibility, DAILY_CAP, meetsThreshold, type EligibilityContext } from './application-eligibility.ts'
import { autoApplyValues, markApplied, openForm, type FormSession } from './apply.ts'
import { atsScoreExact, masterToText } from './ats.ts'
import { addAttachment } from './attachments.ts'
import { aiAvailable } from './ai.ts'
import { applications, autoApplies, getSettings, jobs, logEvent, reserveKeys, resumes, transaction } from './db.ts'
import { createApplication, engineStatus } from './engine.ts'
import { loadResume } from './finder.ts'
import { validResumeFile, verifyTailored } from './resume-check.ts'
import { waitForTailored } from './tailoring.ts'
import type { AutoApplyRecord, AutoApplyStatus, EligibilityDecision, JobRecord, ScoredJob, Settings, TailoredResume } from './types.ts'

/**
 * Auto-apply: for jobs whose initial verified ATS match is at least the
 * minimum (40), the app makes a verified tailored resume, fills the
 * employer's form and (when live) submits it
 * without asking first. Each job has one record in the `autoapply` table that
 * moves through:
 *
 *   queued → verifying → preparing_resume → opening_application → filling_form
 *          → dry_run_complete                (dry run: stops before Submit)
 *          → submitting → submitted          (confirmation page seen)
 *                       → submission_unknown (no confirmation: never retried)
 *   any step → manual_review | skipped | failed, with the reason.
 *
 * Status changes are atomic, so two runs can never work on the same job;
 * vacancy identities are reserved so two listings of one job are applied
 * once; and the daily limit is checked in the same transaction that claims
 * the Submit.
 */

const DAY = 86_400_000
/** India Standard Time: UTC+5:30, no daylight saving. */
const IST_OFFSET = 5.5 * 3_600_000
const CONFIRM_WAIT_MS = 60_000
const MAX_ATTEMPTS = 2
/** Waits before each automatic retry of a temporary problem; then it stays with you. */
const RETRY_DELAYS = [30 * 60_000, 2 * 3_600_000, 6 * 3_600_000]
const IN_PROGRESS: AutoApplyStatus[] = ['verifying', 'preparing_resume', 'opening_application', 'filling_form']
/** Count toward the daily limit until resolved. */
const SENT: AutoApplyStatus[] = ['submitting', 'submitted', 'submission_unknown']
/** Application statuses that mean you already applied. */
const SUBMITTED_APP = ['applied', 'interview', 'offer', 'rejected', 'no_response', 'withdrawn']

export type OpenForm = (url: string) => Promise<FormSession>

const norm = (s: string): string => s.toLowerCase().replace(/\b(inc|ltd|llc|pvt|private|limited|technologies|labs)\b|[^a-z0-9]/g, '')

/** Midnight in India for the day containing `now`. */
export const istDayStart = (now: number): number => Math.floor((now + IST_OFFSET) / DAY) * DAY - IST_OFFSET
const istHour = (now: number): number => new Date(now + IST_OFFSET).getUTCHours()

/** The identities of a vacancy: requisition id, canonical URLs, and company + title. */
export function vacancyKeys(job: Pick<ScoredJob, 'company' | 'title' | 'url' | 'links'>): string[] {
  const keys = new Set([`role:${norm(job.company)}|${norm(job.title)}`])
  const target = adapterFor(job)
  const req = target?.adapter.requisitionId(target.url)
  if (target && req) keys.add(`req:${target.adapter.name.toLowerCase()}:${req}`)
  for (const u of [job.url, target?.url.toString()]) {
    const c = u && canonicalUrl(u)
    if (c) keys.add(`url:${c}`)
  }
  return [...keys]
}

/** An earlier application (by you or auto-apply) to the same vacancy under another listing. */
export function findDuplicate(rec: JobRecord): string | null {
  const keys = new Set(vacancyKeys(rec.job))
  const overlaps = (job: ScoredJob | undefined): boolean => Boolean(job && vacancyKeys(job).some((k) => keys.has(k)))
  for (const app of applications.list({ status: SUBMITTED_APP })) {
    const other = jobs.get(app.jobId)
    if (app.jobId === rec.id || overlaps(other?.job)) return `${other?.job.title ?? 'this job'} at ${other?.job.company ?? rec.job.company}`
  }
  for (const r of autoApplies.list({ status: SENT })) {
    if (r.jobId === rec.id) continue
    if (overlaps(jobs.get(r.jobId)?.job)) return `${r.title} at ${r.company} (auto-applied)`
  }
  return null
}

// Re-exported: these checks live in resume-check.ts, shared with tailoring.
export { validResumeFile, verifyTailored } from './resume-check.ts'

/** What every eligibility check needs except the job itself (read once per batch). */
export function eligibilityBase(): Omit<EligibilityContext, 'duplicateOf'> {
  const stored = loadResume()
  return {
    settings: getSettings(),
    resumeText: stored ? (stored.master ? masterToText(stored.master) : stored.text) : null,
    yearsExperience: stored?.profile.yearsExperience ?? null,
    hasResumeFile: validResumeFile(stored?.file)
  }
}

export function evaluate(rec: JobRecord, now = Date.now(), base = eligibilityBase()): EligibilityDecision {
  return checkEligibility(rec, { ...base, duplicateOf: findDuplicate(rec) }, now)
}

/** Submissions counted toward today's limit (India time): submitted, submitting, or outcome unknown. */
export function usedToday(company?: string, now = Date.now()): number {
  const since = istDayStart(now)
  return autoApplies
    .list({ status: SENT })
    .filter((r) => r.dryRun === false && (r.submittedAt ?? r.updatedAt) >= since && (!company || norm(r.company) === norm(company))).length
}

function dryRunsToday(now = Date.now()): number {
  const since = istDayStart(now)
  return autoApplies.list({ status: 'dry_run_complete' }).filter((r) => r.updatedAt >= since).length
}

export function withinActiveHours(hours: { start: number; end: number }, now = Date.now()): boolean {
  if (hours.start === hours.end) return true
  const h = istHour(now)
  return hours.start < hours.end ? h >= hours.start && h < hours.end : h >= hours.start || h < hours.end
}

/** True when Submit would really be pressed: on, not a dry run. */
export function liveMode(s: Settings): boolean {
  return s.autoApply.enabled && !s.autoApply.dryRun && s.autoApply.autoSubmitSupportedForms
}

function save(rec: AutoApplyRecord, status: AutoApplyStatus, detail: string, patch: Partial<AutoApplyRecord> = {}): AutoApplyRecord {
  const now = Date.now()
  return autoApplies.put({ ...rec, ...patch, status, updatedAt: now, history: [...rec.history, { at: now, status, detail }].slice(-60) })
}

function approveForAutoApply(jobId: string): string {
  const needsYou = getSettings().autoApply.requireApplicationApproval
  const app = createApplication(jobId, !needsYou)
  if (app.status === 'pending_approval' && !needsYou) {
    applications.put({ ...app, status: 'approved', updatedAt: Date.now() })
    logEvent('approved', 'Approved automatically for auto-apply', { applicationId: app.id })
  }
  return app.id
}

function routeDecision(rec: AutoApplyRecord, decision: EligibilityDecision): AutoApplyRecord {
  const base = { eligibility: decision, atsScore: decision.verifiedAtsScore }
  const reason = decision.reasons.join('; ')
  if (decision.route === 'skip') return save(rec, 'skipped', reason, { ...base, reason })
  if (decision.route === 'manual_review') {
    const app = createApplication(rec.jobId, false)
    return save(rec, 'manual_review', reason, { ...base, applicationId: app.id, reason })
  }
  if (getSettings().autoApply.preventDuplicates) {
    const holder = reserveKeys(rec.jobId, rec.keys)
    if (holder) {
      const other = jobs.get(holder)?.job
      const why = `Same vacancy as ${other ? `${other.title} at ${other.company}` : 'another listing'}, which auto-apply already has`
      return save(rec, 'skipped', why, { ...base, reason: why })
    }
  }
  return save(rec, 'queued', `Eligible: ATS ${fmtScore(decision.verifiedAtsScore)}`, { ...base, reason: null })
}

const fmtScore = (n: number | null): string => (n === null ? '—' : `${Math.round(n * 10) / 10}%`)

function newRecord(rec: JobRecord, decision: EligibilityDecision, now: number): AutoApplyRecord {
  const target = adapterFor(rec.job)
  return {
    id: rec.id,
    jobId: rec.id,
    applicationId: applications.list({ jobId: rec.id })[0]?.id ?? null,
    company: rec.job.company,
    title: rec.job.title,
    source: rec.job.source,
    jobUrl: rec.job.url,
    url: target ? target.adapter.formUrl(target.url) : null,
    status: 'verifying',
    dryRun: null,
    atsScore: decision.verifiedAtsScore,
    tailoredAtsScore: null,
    eligibility: decision,
    keys: vacancyKeys(rec.job),
    resume: null,
    filled: [],
    unresolved: [],
    submittedAt: null,
    confirmation: null,
    proofId: null,
    reason: null,
    attempts: 0,
    history: [{ at: now, status: 'verifying', detail: 'Checked for auto-apply' }],
    createdAt: now,
    updatedAt: now
  }
}

/**
 * For a job found on a board but applied to on Greenhouse, Lever or Ashby,
 * looks up when the employer first published it (once per job).
 */
export async function resolvePostingDate(rec: JobRecord): Promise<JobRecord> {
  const job = rec.job
  if (job.postedAtSource === 'employer' || job.employerPostedAt !== undefined) return rec
  const target = adapterFor(job)
  if (!target) return rec
  try {
    const at = await target.adapter.firstPublished(target.url)
    return jobs.put({ ...rec, job: { ...job, employerPostedAt: at } })
  } catch (err) {
    // A 404 means the posting is gone; other errors are retried next time.
    if (/HTTP 404/.test((err as Error).message)) return jobs.put({ ...rec, job: { ...job, employerPostedAt: null } })
    return rec
  }
}

/**
 * Checks analyzed jobs that have no auto-apply decision yet (or were skipped
 * earlier, in case your settings or resume changed) and queues eligible ones.
 */
export async function evaluateAutoApply(now = Date.now()): Promise<{ queued: number; manual: number }> {
  const base = eligibilityBase()
  const threshold = base.settings.autoApply.minAtsScore
  let queued = 0
  let manual = 0
  for (let rec of jobs.list({ status: ['new', 'shortlisted'] })) {
    if (!rec.analysis) continue
    const existing = autoApplies.get(rec.id)
    const retry = existing ? retryDue(existing, now) : false
    if (existing && !retry && !(existing.status === 'skipped' && existing.attempts === 0)) continue
    // Only worth a lookup when the score could qualify.
    if (rec.analysis.ai && meetsThreshold(rec.analysis.atsScore + 0.5, threshold)) rec = await resolvePostingDate(rec)
    const decision = evaluate(rec, now, base)
    // Unchanged skip: nothing to record.
    if (existing && !retry && decision.route === 'skip' && existing.reason === decision.reasons.join('; ')) continue
    let record = existing ?? newRecord(rec, decision, now)
    if (!existing && !autoApplies.insertIfAbsent(record)) continue
    if (retry) {
      // A fresh decision either way; a retry is only used up when it is still eligible.
      record = autoApplies.put({ ...record, issue: decision.eligible ? null : 'ineligible', retryAt: null, autoRetries: (record.autoRetries ?? 0) + (decision.eligible ? 1 : 0) })
      logEvent('auto_apply', `Rechecked after a temporary problem: ${rec.job.title} at ${rec.job.company}: ${decision.eligible ? 'still eligible, queued again' : 'no longer eligible'}`, { jobId: rec.id })
    }
    const routed = routeDecision(record, decision)
    if (routed.status === 'queued') {
      queued++
      logEvent('auto_apply', `Queued for auto-apply: ${rec.job.title} at ${rec.job.company} (ATS ${fmtScore(decision.verifiedAtsScore)})`, { jobId: rec.id })
      // Live: eligible jobs do not wait in the approval queue (unless you asked to approve each one).
      if (liveMode(base.settings)) approveForAutoApply(rec.id)
    } else if (routed.status === 'manual_review') {
      manual++
    }
  }
  return { queued, manual }
}

/** Automation trouble rather than a rule or a question for you (for records saved before `issue` existed). */
const TEMPORARY_REASON = /does not show this job title and company|could not be attached|Submit button|Tailoring failed|files are missing|No tailored resume was produced|failed the factual check/

/**
 * A job that stopped before Submit because of a temporary problem may be
 * retried once its wait is over, and never if Submit was ever pressed.
 */
export function retryDue(r: AutoApplyRecord, now = Date.now()): boolean {
  if (r.status !== 'manual_review' && r.status !== 'failed') return false
  const issue = r.issue ?? (r.reason && TEMPORARY_REASON.test(r.reason) ? 'temporary' : null)
  if (issue !== 'temporary' || r.submittedAt || r.history.some((h) => SENT.includes(h.status))) return false
  if ((r.autoRetries ?? 0) >= RETRY_DELAYS.length) return false
  return (r.retryAt ?? 0) <= now
}

/**
 * The resume to send: this job's tailored resume (made now if needed), after
 * checking it again against your original. Auto-apply never sends a resume
 * that fails the check, and never falls back to the untailored original.
 */
async function chooseResume(rec: AutoApplyRecord): Promise<{ files: string[]; resume: NonNullable<AutoApplyRecord['resume']>; tailoredAtsScore: number; note: string } | string> {
  let t: TailoredResume
  try {
    // Shared with manual applications: reuses a current version or one already being made.
    t = await waitForTailored(rec.jobId, { retryFailed: true })
  } catch (err) {
    const message = (err as Error).message
    return /^Tailoring|factual check|files are missing/.test(message) ? message : `Tailoring failed: ${message}`
  }
  const files = [t.files.pdf, t.files.docx].filter(validResumeFile)
  if (!files.length) return 'The tailored resume files are missing or unreadable'
  const job = jobs.get(rec.jobId)
  const tailoredAtsScore = job?.analysis ? atsScoreExact(job.analysis.keywords, masterToText(t.resume)) : t.atsAfter
  return {
    files,
    resume: { file: files[0], kind: 'tailored', resumeId: t.id },
    tailoredAtsScore,
    note: `Tailored resume verified against your original: ATS ${fmtScore(rec.atsScore)} → ${fmtScore(tailoredAtsScore)}`
  }
}

const STOP_WORDS = new Set(['and', 'the', 'for', 'with', 'remote', 'india', 'hybrid', 'onsite'])

/** The opened page is this job's form: most of the title's words and the company appear. */
export function pageMatchesJob(text: string, url: string, job: Pick<ScoredJob, 'title' | 'company'>): boolean {
  const lower = text.toLowerCase()
  const words = job.title.toLowerCase().split(/[^a-z0-9+#]+/).filter((w) => w.length > 2 && !STOP_WORDS.has(w))
  const titleOk = words.length === 0 || words.filter((w) => lower.includes(w)).length / words.length >= 0.6
  // Pages often shorten the name ("Sarvam" for "Sarvam AI"): the first distinctive word is enough.
  const company = norm(job.company)
  const word = job.company.toLowerCase().split(/[^a-z0-9]+/).find((w) => w.length >= 3 && !GENERIC_COMPANY_WORDS.has(w)) ?? ''
  const page = norm(text)
  const link = norm(url)
  const companyOk = !company || page.includes(company.slice(0, 12)) || link.includes(company.slice(0, 8)) || (word !== '' && (page.includes(word) || link.includes(word)))
  return titleOk && companyOk
}

const GENERIC_COMPANY_WORDS = new Set(['the', 'inc', 'ltd', 'llc', 'pvt', 'private', 'limited', 'technologies', 'technology', 'labs', 'india', 'software', 'solutions', 'systems', 'group', 'global', 'corp', 'company'])

const CLOSED = /no longer (accepting applications|available|open)|position has been filled|job (is )?not found|this job (has been|is) closed/i
const CONFIRMATION_REF = /(?:reference|confirmation|application)\s*(?:number|id|no\.?|#)\s*[:#]?\s*([A-Z0-9][A-Z0-9-]{3,})/i

export interface ProcessOptions {
  /** false = dry run: everything except pressing Submit. */
  live: boolean
  /** You started this one job yourself (stage B): skips the on/off and dry-run settings, nothing else. */
  liveTest?: boolean
  open?: OpenForm
  confirmWaitMs?: number
}

const label = (s: AutoApplyStatus): string => s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())

/**
 * Runs one queued job through the pipeline. Returns the final record, or null
 * if the job was not in a state to run (paused, or another run claimed it).
 */
export async function processAutoApply(jobId: string, opts: ProcessOptions): Promise<AutoApplyRecord | null> {
  if (getSettings().paused) return null
  const from: AutoApplyStatus[] = opts.live ? ['queued', 'dry_run_complete'] : ['queued']
  if (!autoApplies.transition(jobId, from, 'verifying')) return null
  let rec = autoApplies.get(jobId)!
  rec = save(rec, 'verifying', opts.live ? `Started (${opts.liveTest ? 'live test' : 'live'})` : 'Started (dry run: nothing will be submitted)', {
    dryRun: !opts.live,
    attempts: rec.attempts + 1
  })
  const job = jobs.get(jobId)
  let session: FormSession | null = null
  let phase: 'before' | 'after' = 'before'
  const stop = (status: AutoApplyStatus, reason: string, patch: Partial<AutoApplyRecord> = {}): AutoApplyRecord => {
    if (rec.applicationId) logEvent('auto_apply', `${label(status)}: ${reason}`, { applicationId: rec.applicationId })
    const issue = patch.issue ?? (['submitted', 'queued', 'dry_run_complete', 'submission_unknown'].includes(status) ? null : rec.issue ?? null)
    return (rec = save(rec, status, reason, { reason, ...patch, issue }))
  }
  /** Stopped before Submit by an automation problem: retried later, after a fresh eligibility check. */
  const temporary = (status: AutoApplyStatus, reason: string, patch: Partial<AutoApplyRecord> = {}): AutoApplyRecord => {
    const used = rec.autoRetries ?? 0
    const retryAt = used < RETRY_DELAYS.length ? Date.now() + RETRY_DELAYS[used] : null
    return stop(status, retryAt ? `${reason} (will retry automatically after a fresh check)` : reason, { ...patch, issue: 'temporary', retryAt })
  }
  const needsYou = (reason: string): AutoApplyRecord => stop('manual_review', reason, { issue: 'needs_you' })
  // Safe checkpoint: a pause puts the job back in the queue, untouched, before anything is sent.
  const paused = (): boolean => getSettings().paused
  const pausedStop = (): AutoApplyRecord => stop('queued', 'Paused; will continue after you resume', { reason: null, attempts: rec.attempts - 1 })
  const ineligible = (decision: EligibilityDecision): AutoApplyRecord =>
    stop(decision.route === 'manual_review' ? 'manual_review' : 'skipped', decision.reasons.join('; '), { eligibility: decision, atsScore: decision.verifiedAtsScore, issue: 'ineligible' })

  try {
    if (!job) return stop('failed', 'Job no longer exists', { issue: 'ineligible' })
    // Re-check: the resume, settings or other applications may have changed since it was queued.
    let decision = evaluate(job)
    if (!decision.eligible) return ineligible(decision)
    rec = save(rec, 'verifying', `Eligible: ATS ${fmtScore(decision.verifiedAtsScore)}`, { eligibility: decision, atsScore: decision.verifiedAtsScore })
    const applicationId = opts.live ? approveForAutoApply(jobId) : createApplication(jobId, false).id
    if (opts.live && !opts.liveTest && applications.get(applicationId)?.status === 'pending_approval') {
      return stop('queued', 'Waiting for you to approve the application (Settings: approve each application)', { applicationId, reason: null })
    }
    rec = save(rec, 'preparing_resume', 'Application record ready', { applicationId })

    const chosen = await chooseResume(rec)
    if (typeof chosen === 'string') return /OPENAI_API_KEY|not been prepared|Upload your resume/.test(chosen) ? needsYou(chosen) : temporary('manual_review', chosen)
    if (paused()) return pausedStop()
    if (opts.live) applications.update(applicationId, { resumeId: chosen.resume.resumeId, updatedAt: Date.now() })
    rec = save(rec, 'opening_application', chosen.note, { resume: chosen.resume, tailoredAtsScore: chosen.tailoredAtsScore })

    const s = getSettings()
    const target = adapterFor(job.job)
    if (!target) return stop('manual_review', 'No supported application form', { issue: 'ineligible' })
    session = await (opts.open ?? openForm)(target.adapter.formUrl(target.url))
    const page = await session.text()
    if (CLOSED.test(page)) return stop('skipped', 'The posting says it is closed', { issue: 'ineligible' })
    if (!pageMatchesJob(page, session.url(), job.job)) return temporary('manual_review', 'The application page does not show this job title and company')
    if (await session.captcha()) return needsYou('The page shows a verification challenge (CAPTCHA or bot check); apply by hand')
    if (paused()) return pausedStop()

    rec = save(rec, 'filling_form', `Opened the ${target.adapter.name} form`)
    const report = await session.fill({ values: autoApplyValues(s), resumeFiles: chosen.files, answers: s.autoApply.answers })
    rec = save(rec, 'filling_form', `Filled ${report.filled.length} field(s)`, { filled: report.filled, unresolved: report.unresolved })
    if (report.signIn) return needsYou('The form asks you to sign in or enter a verification code')
    if (!report.resumeAttached) return temporary('manual_review', 'The resume could not be attached to the form')
    if (report.unresolved.length) return needsYou(`Questions need your answer: ${report.unresolved.slice(0, 8).join('; ')}`)
    if (report.captcha) return needsYou('The form shows a verification challenge (CAPTCHA); apply by hand')
    if (paused()) return pausedStop()

    if (!opts.live) {
      return stop(
        'dry_run_complete',
        `Dry run: filled ${report.filled.length} field(s) and attached the tailored resume (ATS ${fmtScore(rec.atsScore)} → ${fmtScore(chosen.tailoredAtsScore)}); all required questions answered. Nothing was submitted.`
      )
    }

    // Immediately before Submit: eligibility again, then pause and limits in the same transaction as the claim.
    decision = evaluate(job)
    if (!decision.eligible) return ineligible(decision)
    const blocked = transaction(() => {
      const fresh = getSettings()
      const gateSettings = opts.liveTest ? { ...fresh, autoApply: { ...fresh.autoApply, enabled: true, dryRun: false, autoSubmitSupportedForms: true } } : fresh
      const gate = canAutoApply(decision, gateSettings, { paused: fresh.paused, usedToday: usedToday(), usedTodayForCompany: usedToday(job.job.company) })
      if (!gate.ok) return gate.reason
      if (!withinActiveHours(fresh.autoApply.activeHours) && !opts.liveTest) return 'Outside your submission hours'
      return autoApplies.transition(jobId, ['filling_form'], 'submitting') ? null : 'Another run took over this job'
    })
    if (blocked) return stop('queued', `Not submitted yet: ${blocked}`, { reason: null })
    rec = save(autoApplies.get(jobId)!, 'submitting', 'Pressing Submit', { submittedAt: Date.now() })
    phase = 'after'
    if (!(await session.submit(target.adapter.submitSelector))) {
      phase = 'before'
      return temporary('manual_review', 'Could not find the Submit button', { submittedAt: null })
    }

    const deadline = Date.now() + (opts.confirmWaitMs ?? CONFIRM_WAIT_MS)
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, Math.min(2000, opts.confirmWaitMs ?? 2000)))
      const text = await session.text()
      if (target.adapter.confirmed(session.url(), text)) {
        const confirmation = text.match(CONFIRMATION_REF)?.[1] ?? (text.split('\n').find((l) => /thank|received|submitted/i.test(l))?.trim().slice(0, 200) || 'Confirmation page shown')
        let proofId: string | null = null
        if (s.autoApply.captureSubmissionProof) {
          const shot = await session.screenshot()
          if (shot) proofId = addAttachment(applicationId, { name: 'confirmation.png', data: shot, kind: 'confirmation' }).id
        }
        markApplied(applicationId, `Submitted automatically (auto-apply) on the ${target.adapter.name} form; confirmation: ${confirmation}`)
        await session.close()
        session = null
        return stop('submitted', `Submitted; ${confirmation}`, { confirmation, proofId, reason: null })
      }
      if (await session.captcha()) break
    }
    const shot = await session.screenshot()
    const proofId = shot ? addAttachment(applicationId, { name: 'after-submit-unconfirmed.png', data: shot, kind: 'upload' }).id : null
    // What the page said instead, so you can tell what happened.
    const shown = (await session.text().catch(() => '')).replace(/\s+/g, ' ').trim().slice(0, 400)
    // Left open so you can see what happened.
    session = null
    return stop(
      'submission_unknown',
      `Submit was pressed but no confirmation appeared${shown ? `; the page then showed: "${shown}"` : ''}. Check the open window and your email; it will not be retried.`,
      { proofId }
    )
  } catch (err) {
    const message = (err as Error).message
    if (phase === 'after') return stop('submission_unknown', `Error after pressing Submit (${message}). Check your email; it will not be retried.`)
    if (rec.attempts < MAX_ATTEMPTS) return stop('queued', `Error: ${message}. Will try once more.`, { reason: null })
    return temporary('failed', message)
  } finally {
    if (session) await session.close()
  }
}

/**
 * After a restart: work that stopped before Submit goes back in the queue;
 * work that stopped while submitting is marked unknown and never retried.
 */
export function recoverAutoApply(): number {
  let n = 0
  for (const rec of autoApplies.list({ status: [...IN_PROGRESS, 'submitting'] })) {
    if (rec.status === 'submitting') {
      save(rec, 'submission_unknown', 'The app stopped while submitting. Check your email or the employer portal; it will not be retried.', {
        reason: 'The app stopped while submitting; check whether it went through'
      })
    } else {
      save(rec, 'queued', 'The app restarted before submitting; queued again')
    }
    n++
  }
  return n
}

/** One scheduler step: decide on new jobs, then run at most one application. */
export async function autoApplyStep(opts: { open?: OpenForm; now?: number; confirmWaitMs?: number } = {}): Promise<AutoApplyRecord | null> {
  const s = getSettings()
  if (!s.autoApply.enabled) return null
  const now = opts.now ?? Date.now()
  await evaluateAutoApply(now)
  if (s.paused || !withinActiveHours(s.autoApply.activeHours, now)) return null
  const live = liveMode(s)
  const limit = Math.min(s.autoApply.maxApplicationsPerDay, DAILY_CAP)
  if ((live ? usedToday(undefined, now) : dryRunsToday(now)) >= limit) return null
  const statuses: AutoApplyStatus[] = live ? ['queued', 'dry_run_complete'] : ['queued']
  const next = autoApplies
    .list({ status: statuses })
    .sort((a, b) => a.createdAt - b.createdAt)
    .find((r) => {
      if (live && usedToday(r.company, now) >= s.autoApply.maxApplicationsPerCompanyPerDay) return false
      // Waiting for your approval: skip without opening the browser.
      const app = r.applicationId ? applications.get(r.applicationId) : null
      return !(live && s.autoApply.requireApplicationApproval && app?.status !== 'approved')
    })
  return next ? processAutoApply(next.id, { live, open: opts.open, confirmWaitMs: opts.confirmWaitMs }) : null
}

/** Checks one job now and records the decision (works even when auto-apply is off). */
export async function checkJob(jobId: string): Promise<AutoApplyRecord> {
  let rec = jobs.get(jobId)
  if (!rec) throw new Error('Job not found')
  rec = await resolvePostingDate(rec)
  const decision = evaluate(rec)
  const existing = autoApplies.get(jobId)
  const busy: AutoApplyStatus[] = [...IN_PROGRESS, 'queued', ...SENT]
  if (existing && busy.includes(existing.status)) return autoApplies.put({ ...existing, eligibility: decision, atsScore: decision.verifiedAtsScore })
  if (existing) return routeDecision(existing, decision)
  const fresh = newRecord(rec, decision, Date.now())
  autoApplies.insertIfAbsent(fresh)
  return routeDecision(fresh, decision)
}

/** You checked a job whose outcome was unknown: record what really happened. */
export function resolveUnknown(jobId: string, submitted: boolean): AutoApplyRecord {
  const rec = autoApplies.get(jobId)
  if (!rec || rec.status !== 'submission_unknown') throw new Error('Only applications with an unknown outcome can be resolved.')
  if (submitted && rec.applicationId) markApplied(rec.applicationId, 'You confirmed the auto-apply submission went through')
  return save(rec, submitted ? 'submitted' : 'failed', submitted ? 'You confirmed it was submitted' : 'You confirmed it was not submitted', {
    reason: submitted ? null : 'Not submitted (confirmed by you)'
  })
}

export interface AutoApplyStats {
  /** running: will submit eligible jobs; error: the last scheduler run failed. */
  state: 'running' | 'paused' | 'off' | 'dry_run' | 'error'
  /** What stops it from submitting anything right now, in words. */
  blockers: string[]
  lastError: string | null
  threshold: number
  /** Jobs found in the last 24 hours. */
  discovered24h: number
  /** Jobs that passed every check (queued, in progress, dry-run passed or submitted). */
  qualifying: number
  enabled: boolean
  dryRun: boolean
  live: boolean
  aboveThreshold: number
  queue: number
  submittedToday: number
  dailyLimit: number
  /** Toward today's limit, including unknown outcomes. */
  usedToday: number
  submittedThisWeek: number
  submitted: number
  dryRuns: number
  manualReview: number
  unknown: number
  failed: number
}

export function autoApplyStats(now = Date.now()): AutoApplyStats {
  const s = getSettings()
  const aa = s.autoApply
  const all = autoApplies.list({}, 100_000)
  const real = all.filter((r) => r.status === 'submitted' && r.dryRun === false)
  const count = (...st: AutoApplyStatus[]) => all.filter((r) => st.includes(r.status)).length
  const stored = loadResume()
  const blockers = [
    ...(s.paused ? ['Automation is paused (press Resume automation)'] : []),
    ...(!aa.enabled ? ['Auto-apply is turned off in Settings'] : []),
    ...(aa.dryRun ? ['Dry run is on: forms are checked but not submitted'] : []),
    ...(!aiAvailable() ? ['Add OPENAI_API_KEY to .env: ATS scores cannot be verified without it'] : []),
    ...(!stored ? ['Upload your resume'] : !validResumeFile(stored.file) ? ['Upload your resume again (Overview → Replace resume) so the file can be attached'] : []),
    ...((['firstName', 'lastName', 'email', 'phone'] as const).some((k) => !s.applicant[k].trim()) ? ['Fill in your name, email and phone (Settings → Application details)'] : [])
  ]
  const lastError = engineStatus().lastError
  return {
    state: s.paused ? 'paused' : !aa.enabled ? 'off' : lastError ? 'error' : aa.dryRun ? 'dry_run' : 'running',
    blockers,
    lastError,
    threshold: aa.minAtsScore,
    discovered24h: jobs.list().filter((j) => j.foundAt >= now - DAY).length,
    qualifying: all.filter((r) => r.eligibility.eligible && r.status !== 'skipped' && r.status !== 'manual_review').length,
    enabled: aa.enabled,
    dryRun: aa.dryRun,
    live: liveMode(s),
    aboveThreshold: jobs.list().filter((j) => j.analysis?.ai && meetsThreshold(j.analysis.atsScore, aa.minAtsScore)).length,
    queue: count('queued', ...IN_PROGRESS),
    submittedToday: real.filter((r) => (r.submittedAt ?? 0) >= istDayStart(now)).length,
    dailyLimit: Math.min(aa.maxApplicationsPerDay, DAILY_CAP),
    usedToday: usedToday(undefined, now),
    submittedThisWeek: real.filter((r) => (r.submittedAt ?? 0) >= now - 7 * DAY).length,
    submitted: real.length,
    dryRuns: count('dry_run_complete'),
    manualReview: count('manual_review'),
    unknown: count('submission_unknown'),
    failed: count('failed')
  }
}

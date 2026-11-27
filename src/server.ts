import { existsSync } from 'node:fs'
import { join } from 'node:path'
import express, { type NextFunction, type Request, type Response } from 'express'
import multer from 'multer'
import { aiAvailable, aiModel, aiProvider } from './ai.ts'
import { autofillApplication, markApplied } from './apply.ts'
import { addAttachment, deleteAttachment, getAttachment } from './attachments.ts'
import { ADAPTERS, MANUAL_ONLY } from './application-adapters/index.ts'
import { DAILY_CAP, meetsThreshold, trustedPostedAt } from './application-eligibility.ts'
import { autoApplyStats, checkJob, eligibilityBase, evaluate, processAutoApply, resolveUnknown } from './auto-apply.ts'
import { addManualContact, findContacts } from './contacts.ts'
import {
  applications,
  autoApplies,
  contacts,
  DEFAULT_SETTINGS,
  emails,
  events,
  getSettings,
  jobs,
  logEvent,
  NotFoundError,
  replies,
  resumes,
  ROOT,
  saveSettings
} from './db.ts'
import { analyze, createApplication, engineStatus, exclusive, runDiscovery, startScheduler, tick } from './engine.ts'
import { addCompany, loadCompanies, loadResume, prefillApplicant, resumeFileName, saveResume, toCsv } from './finder.ts'
import { ATS_NAMES, detectBoard } from './sources/careers.ts'
import { mailConfigured } from './mailer.ts'
import { parseMasterResume } from './master.ts'
import { checkReplies, draftOutreach, emailAttachment, sendEmail } from './outreach.ts'
import { resumeText } from './resume.ts'
import { ensureTailored, resumeForAutofill, TailoringError, tailoringStatus, waitForTailored } from './tailoring.ts'
import { APPLICATION_STATUSES, ROLES, type ApplicationStatus, type Approval, type JobStatus, type LocationMode, type Settings } from './types.ts'

try {
  process.loadEnvFile()
} catch {
  // .env is optional
}

const app = express()
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } })
app.use(express.json({ limit: '1mb' }))
app.use(express.static(join(ROOT, 'public')))

const need = <T>(value: T | null, what: string): T => {
  if (value === null) throw new NotFoundError(`${what} not found`)
  return value
}

// --- Overview -----------------------------------------------------------------

app.get('/api/overview', (_req, res) => {
  const resume = loadResume()
  const appCounts = applications.countByStatus()
  const emailCounts = emails.countByStatus()
  res.json({
    resume: resume && {
      fileName: resume.fileName,
      profile: resume.profile,
      uploadedAt: resume.uploadedAt,
      tailoringReady: Boolean(resume.master),
      masterError: resume.masterError,
      hasFile: Boolean(resume.file && existsSync(resume.file))
    },
    settings: getSettings(),
    engine: engineStatus(),
    autoApply: autoApplyStats(),
    config: {
      ai: aiAvailable(),
      aiLabel: aiProvider() ? `${aiProvider() === 'openai' ? 'OpenAI' : 'Claude'} (${aiModel()})` : null,
      mail: mailConfigured(),
      hunter: Boolean(process.env.HUNTER_API_KEY),
      prospeo: Boolean(process.env.PROSPEO_API_KEY),
      jsearch: Boolean(process.env.JSEARCH_API_KEY),
      adzuna: Boolean(process.env.ADZUNA_APP_ID && process.env.ADZUNA_APP_KEY)
    },
    counts: {
      jobs: jobs.countByStatus(),
      applications: appCounts,
      emails: emailCounts,
      resumes: resumes.list({}, 100000).length,
      companies: loadCompanies().length,
      replies: replies.countByStatus(),
      approvals: (appCounts.pending_approval ?? 0) + (emailCounts.draft ?? 0)
    },
    activity: events.list({}, 40)
  })
})

app.get('/api/events', (_req, res) => {
  res.json(events.list({}, 300))
})

// --- Resume and settings --------------------------------------------------------

app.post('/api/resume', upload.single('resume'), async (req, res) => {
  if (!req.file) throw new Error('Choose a resume file.')
  const text = await resumeText(req.file.buffer, req.file.originalname)
  let master = null
  let masterError: string | undefined
  if (aiAvailable()) {
    try {
      master = await parseMasterResume(text)
    } catch (err) {
      masterError = (err as Error).message
    }
  }
  const stored = saveResume(req.file.originalname, text, master, masterError, req.file.buffer)
  prefillApplicant(stored)
  logEvent('resume', `Uploaded ${stored.fileName}${master ? '' : ' (tailoring needs OPENAI_API_KEY)'}`)
  res.json({ fileName: stored.fileName, profile: stored.profile, tailoringReady: Boolean(master), masterError })
})

app.get('/api/resume/master', (_req, res) => {
  res.json(loadResume()?.master ?? null)
})

const LOCATIONS: LocationMode[] = ['india+remote', 'india', 'remote', 'anywhere']
const APPROVALS: Approval[] = ['approve', 'auto']
const num = (v: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}
const text = (v: unknown, max = 300): string => (typeof v === 'string' ? v.trim().slice(0, max) : '')

function parseSettings(body: Partial<Settings>, current: Settings): Settings {
  const search = { ...current.search, ...body.search }
  const auto = { ...current.automation, ...body.automation }
  const aa = { ...current.autoApply, ...body.autoApply }
  const hours = { ...current.autoApply.activeHours, ...body.autoApply?.activeHours }
  const roles = Array.isArray(search.roles) ? search.roles.filter((r) => ROLES.includes(r)) : current.search.roles
  return {
    paused: typeof body.paused === 'boolean' ? body.paused : current.paused,
    search: {
      enabled: Boolean(search.enabled),
      intervalHours: num(search.intervalHours, 1, 168, 6),
      roles: roles.length ? roles : current.search.roles,
      location: LOCATIONS.includes(search.location) ? search.location : current.search.location,
      hours: num(search.hours, 1, 720, 24),
      includeSenior: Boolean(search.includeSenior)
    },
    automation: {
      analyzeMinScore: num(auto.analyzeMinScore, 0, 101, 50),
      tailorMinScore: num(auto.tailorMinScore, 0, 101, 65),
      queueApplicationMinScore: num(auto.queueApplicationMinScore, 0, 101, 65),
      maxTailorsPerDay: num(auto.maxTailorsPerDay, 0, 100, 10),
      outreach: APPROVALS.includes(auto.outreach) ? auto.outreach : 'approve',
      followups: APPROVALS.includes(auto.followups) ? auto.followups : 'approve',
      followupDays: (Array.isArray(auto.followupDays) ? auto.followupDays : DEFAULT_SETTINGS.automation.followupDays)
        .map((d) => num(d, 1, 60, 5))
        .slice(0, 3)
        .sort((a, b) => a - b),
      dailyEmailLimit: num(auto.dailyEmailLimit, 0, 50, 15)
    },
    autoApply: {
      enabled: Boolean(aa.enabled),
      dryRun: aa.dryRun === true,
      switchedAt: Boolean(aa.enabled) !== current.autoApply.enabled || (aa.dryRun === true) !== current.autoApply.dryRun ? Date.now() : current.autoApply.switchedAt,
      // 40 at the least.
      minAtsScore: num(aa.minAtsScore, 40, 100, 40),
      maxApplicationsPerDay: Math.round(num(aa.maxApplicationsPerDay, 0, DAILY_CAP, 20)),
      jobMaxAgeHours: num(aa.jobMaxAgeHours, 1, 24, 24),
      locationPreference: 'india',
      allowIndiaOnsite: aa.allowIndiaOnsite !== false,
      allowIndiaHybrid: aa.allowIndiaHybrid !== false,
      allowIndiaRemote: aa.allowIndiaRemote !== false,
      allowWorldwideRemoteOpenToIndia: aa.allowWorldwideRemoteOpenToIndia !== false,
      autoSubmitSupportedForms: aa.autoSubmitSupportedForms !== false,
      requireApplicationApproval: aa.requireApplicationApproval === true,
      maxApplicationsPerCompanyPerDay: Math.round(num(aa.maxApplicationsPerCompanyPerDay, 1, 5, 1)),
      captureSubmissionProof: aa.captureSubmissionProof !== false,
      applicantDetailsApproved: aa.applicantDetailsApproved === true,
      platforms: Object.fromEntries(ADAPTERS.map((ad) => [ad.name, aa.platforms?.[ad.name] !== false])),
      excludedCompanies: (Array.isArray(aa.excludedCompanies) ? aa.excludedCompanies : []).map((c) => text(c, 80)).filter(Boolean).slice(0, 200),
      activeHours: { start: Math.round(num(hours.start, 0, 23, 0)), end: Math.round(num(hours.end, 0, 24, 0)) % 24 },
      answers: (Array.isArray(aa.answers) ? aa.answers : [])
        .map((a) => ({ question: text(a?.question, 200), answer: text(a?.answer, 500) }))
        .filter((a) => a.question && a.answer)
        .slice(0, 100),
      // Safety checks cannot be turned off.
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
    applicant: Object.fromEntries(
      Object.keys(DEFAULT_SETTINGS.applicant).map((k) => [k, text({ ...current.applicant, ...body.applicant }[k as keyof Settings['applicant']])])
    ) as Settings['applicant'],
    email: { fromName: text(body.email?.fromName ?? current.email.fromName, 80), signature: text(body.email?.signature ?? current.email.signature, 600) }
  }
}

app.get('/api/settings', (_req, res) => {
  res.json(getSettings())
})

app.put('/api/settings', (req, res) => {
  const next = saveSettings(parseSettings(req.body ?? {}, getSettings()))
  logEvent('settings', next.paused ? 'Automation paused' : 'Settings updated')
  res.json(next)
})

app.post('/api/pause', (req, res) => {
  const paused = req.body?.paused === true
  const next = saveSettings({ ...getSettings(), paused })
  logEvent('settings', paused ? 'Automation paused' : 'Automation resumed')
  res.json(next)
})

// --- Company career pages ----------------------------------------------------------

app.get('/api/companies', (_req, res) => {
  res.json(loadCompanies().map((c) => ({ ...c, system: ATS_NAMES[c.ats] })))
})

app.post('/api/companies', async (req, res) => {
  const board = detectBoard(text(req.body?.url, 500))
  if (!board) {
    throw new Error(`That link is not a supported careers page. Supported: ${Object.values(ATS_NAMES).join(', ')} (e.g. https://jobs.lever.co/company).`)
  }
  const name = text(req.body?.name, 80) || board.slug
  try {
    const { company, jobs } = await addCompany({ ...board, name }, 'added')
    logEvent('companies', `Now watching ${company.name}'s careers page (${ATS_NAMES[company.ats]})`)
    res.json({ company, openJobs: jobs.length })
  } catch (err) {
    throw new Error(`Could not read that careers page: ${(err as Error).message}`)
  }
})

// --- Jobs ----------------------------------------------------------------------

const JOB_STATUSES: JobStatus[] = ['new', 'shortlisted', 'dismissed', 'applied']

app.get('/api/jobs', (req, res) => {
  const status = typeof req.query.status === 'string' && JOB_STATUSES.includes(req.query.status as JobStatus) ? req.query.status : undefined
  const list = jobs.list(status ? { status } : {}).sort((a, b) => b.job.score - a.job.score || b.foundAt - a.foundAt)
  const base = eligibilityBase()
  const now = Date.now()
  // Descriptions are only needed on the detail view.
  res.json(
    list.map((r) => {
      const d = evaluate(r, now, base)
      const ok = (key: string) => d.checks.find((c) => c.key === key)?.ok ?? false
      const posted = trustedPostedAt(r.job).at
      const auto = autoApplies.get(r.id)
      return {
        ...r,
        job: { ...r.job, description: '' },
        auto: {
          verifiedAtsScore: d.verifiedAtsScore,
          aboveThreshold: d.verifiedAtsScore !== null && meetsThreshold(d.verifiedAtsScore, base.settings.autoApply.minAtsScore),
          postedWithin24h: posted !== null && now - posted <= 24 * 3_600_000,
          indiaEligible: ok('location'),
          route: d.route,
          status: auto?.status ?? null
        }
      }
    })
  )
})

app.get('/api/jobs/:id', (req, res) => {
  const rec = need(jobs.get(req.params.id), 'job')
  res.json({
    ...rec,
    resume: rec.resumeId ? resumes.get(rec.resumeId) : null,
    application: applications.list({ jobId: rec.id })[0] ?? null,
    contacts: contacts.list({ jobId: rec.id }),
    autoApply: autoApplies.get(rec.id),
    // Computed now, so it reflects your current resume and settings.
    eligibility: evaluate(rec)
  })
})

app.post('/api/discover', async (_req, res) => {
  const result = await runDiscovery()
  res.json({ scanned: result.scanned, matched: result.jobs.length, added: result.added, sources: result.sources })
})

app.post('/api/jobs/:id/status', (req, res) => {
  const status = req.body?.status as JobStatus
  if (!JOB_STATUSES.includes(status)) throw new Error('Invalid status')
  const rec = need(jobs.get(req.params.id), 'job')
  res.json(jobs.put({ ...rec, status }))
})

app.post('/api/jobs/:id/analyze', async (req, res) => {
  res.json(await analyze(req.params.id))
})

app.post('/api/jobs/:id/tailor', async (req, res) => {
  await waitForTailored(req.params.id, { force: true })
  res.json(jobs.get(req.params.id))
})

app.post('/api/jobs/:id/contacts', async (req, res) => {
  const rec = need(jobs.get(req.params.id), 'job')
  if (req.body?.email) {
    res.json({ contacts: [...contacts.list({ jobId: rec.id }).filter((c) => c.email !== req.body.email), addManualContact(rec.job, req.body)] })
    return
  }
  res.json(await findContacts(rec.job))
})

app.get('/api/jobs.csv', (_req, res) => {
  const list = jobs.list().map((r) => ({ ...r.job, score: r.job.score }))
  res.attachment('jobs.csv').type('text/csv').send(toCsv({ jobs: list, sources: [], scanned: 0, aiRanked: false, searchedAt: Date.now() }))
})

// --- Resumes -------------------------------------------------------------------

app.get('/api/resumes', (_req, res) => {
  res.json(
    resumes.list().map((r) => {
      const job = jobs.get(r.jobId)?.job
      return { id: r.id, jobId: r.jobId, title: job?.title, company: job?.company, createdAt: r.createdAt, atsBefore: r.atsBefore, atsAfter: r.atsAfter, warnings: r.warnings.length }
    })
  )
})

app.get('/api/resumes/:id', (req, res) => {
  res.json(need(resumes.get(req.params.id), 'resume'))
})

app.get('/api/resumes/:id/file', (req, res) => {
  const r = need(resumes.get(req.params.id), 'resume')
  const file = req.query.format === 'pdf' ? r.files.pdf : r.files.docx
  if (!file || !existsSync(file)) throw new NotFoundError('file not found')
  res.download(file, resumeFileName(file))
})

// --- Applications ---------------------------------------------------------------

function applicationView(id: string) {
  const app = need(applications.get(id), 'application')
  const rec = jobs.get(app.jobId)
  return {
    ...app,
    job: rec?.job ?? null,
    analysis: rec?.analysis ?? null,
    resume: app.resumeId ? resumes.get(app.resumeId) : null,
    contacts: contacts.list({ jobId: app.jobId }),
    emails: emails.list({ jobId: app.id }).map((e) => ({ ...e, attachment: emailAttachment(e)?.filename ?? null })),
    replies: replies.list({ jobId: app.id }),
    events: events.list({ jobId: app.id }, 100),
    tailoring: tailoringStatus(app.jobId)
  }
}

app.get('/api/applications', (_req, res) => {
  res.json(
    applications.list().map((a) => {
      const rec = jobs.get(a.jobId)
      const thread = emails.list({ jobId: a.id })
      return {
        ...a,
        title: rec?.job.title,
        company: rec?.job.company,
        score: rec?.job.score,
        ats: a.resumeId ? resumes.get(a.resumeId)?.atsAfter : rec?.analysis?.atsScore,
        emailsSent: thread.filter((e) => e.status === 'sent').length,
        proofs: a.attachments?.length ?? 0,
        source: rec?.job.source,
        auto: (() => {
          const r = autoApplies.get(a.jobId)
          return r
            ? { status: r.status, dryRun: r.dryRun, reason: r.reason, submittedAt: r.submittedAt, resume: r.resume?.kind ?? null, confirmation: r.confirmation, atsScore: r.atsScore, tailoredAtsScore: r.tailoredAtsScore ?? null }
            : null
        })(),
        resumeUsed: a.resumeId ? 'tailored' : 'original',
        replies: replies.list({ jobId: a.id }).length
      }
    })
  )
})

app.get('/api/applications/:id', (req, res) => {
  res.json(applicationView(req.params.id))
})

app.post('/api/applications', (req, res) => {
  res.json(createApplication(String(req.body?.jobId ?? ''), req.body?.approved === true))
})

app.patch('/api/applications/:id', (req, res) => {
  const app = need(applications.get(req.params.id), 'application')
  const status = req.body?.status as ApplicationStatus | undefined
  if (status !== undefined && !APPLICATION_STATUSES.includes(status)) throw new Error('Invalid status')
  if (status === 'applied' && app.status !== 'applied') {
    markApplied(app.id, 'Marked as applied')
  } else if (status && status !== app.status) {
    logEvent('status', `Status changed to ${status.replace('_', ' ')}`, { applicationId: app.id })
  }
  const current = need(applications.get(app.id), 'application')
  applications.put({
    ...current,
    ...(status ? { status } : {}),
    ...(typeof req.body?.notes === 'string' ? { notes: req.body.notes.slice(0, 5000) } : {}),
    updatedAt: Date.now()
  })
  res.json(applicationView(app.id))
})

app.post('/api/applications/:id/approve', (req, res) => {
  const app = need(applications.get(req.params.id), 'application')
  if (app.status === 'pending_approval') {
    applications.put({ ...app, status: 'approved', updatedAt: Date.now() })
    logEvent('approved', 'Application approved', { applicationId: app.id })
  }
  res.json(applicationView(app.id))
})

app.post('/api/applications/:id/attachments', upload.single('file'), (req, res) => {
  if (!req.file) throw new Error('Choose a screenshot or PDF.')
  const id = String(req.params.id)
  addAttachment(id, { name: req.file.originalname, data: req.file.buffer, kind: 'upload' })
  res.json(applicationView(id))
})

app.get('/api/applications/:id/attachments/:attachmentId', (req, res) => {
  const a = getAttachment(req.params.id, req.params.attachmentId)
  if (!existsSync(a.file)) throw new NotFoundError('file not found')
  res.type(a.mime).sendFile(a.file, { headers: { 'content-disposition': `inline; filename="${a.name.replace(/[^\w.() -]/g, '_')}"` } })
})

app.delete('/api/applications/:id/attachments/:attachmentId', (req, res) => {
  deleteAttachment(req.params.id, req.params.attachmentId)
  res.json(applicationView(req.params.id))
})

/**
 * Waits for the verified tailored resume (made now if needed). If it cannot
 * be made, answers with `needsChoice` instead of quietly using your original:
 * you can then ask again with `useOriginal: true`.
 */
app.post('/api/applications/:id/autofill', async (req, res) => {
  const app = need(applications.get(req.params.id), 'application')
  if (getSettings().paused) throw new Error('Automation is paused.')
  if (app.status === 'pending_approval') throw new Error('Approve the application first.')
  let resume
  try {
    resume = await resumeForAutofill(app.jobId, req.body?.useOriginal === true)
  } catch (err) {
    if (!(err instanceof TailoringError)) throw err
    res.json({ needsChoice: true, error: err.message, canUseOriginal: existsSync(loadResume()?.file ?? '') })
    return
  }
  res.json(await autofillApplication(app, resume))
})

app.get('/api/jobs/:id/tailoring', (req, res) => {
  need(jobs.get(req.params.id), 'job')
  res.json(tailoringStatus(req.params.id))
})

/** Starts the tailored resume in the background if needed; `force` makes a new version (Regenerate). */
app.post('/api/jobs/:id/tailoring', (req, res) => {
  need(jobs.get(req.params.id), 'job')
  res.json(ensureTailored(req.params.id, { force: req.body?.force === true, retryFailed: req.body?.force === true }))
})

app.post('/api/applications/:id/outreach', async (req, res) => {
  const app = need(applications.get(req.params.id), 'application')
  const contact = need(contacts.get(String(req.body?.contactId ?? '')), 'contact')
  if (emails.list({ jobId: app.id }).some((e) => e.kind === 'outreach' && e.contactId === contact.id && e.status !== 'cancelled')) {
    throw new Error('An outreach email to this contact already exists.')
  }
  res.json(await draftOutreach(app, contact, loadResume()?.master ?? null))
})

// --- Auto-apply ------------------------------------------------------------------

app.get('/api/auto-apply', (_req, res) => {
  res.json({
    stats: autoApplyStats(),
    records: autoApplies.list({}, 500).sort((a, b) => b.updatedAt - a.updatedAt),
    platforms: { supported: ADAPTERS.map((a) => a.name), manualOnly: MANUAL_ONLY }
  })
})

app.post('/api/auto-apply/:jobId/check', async (req, res) => {
  res.json(await checkJob(req.params.jobId))
})

/** Stage A for one job: everything up to Submit, then stop. */
app.post('/api/auto-apply/:jobId/dry-run', async (req, res) => {
  if (getSettings().paused) throw new Error('Automation is paused.')
  const rec = await checkJob(req.params.jobId)
  if (rec.status !== 'queued') {
    res.json(rec)
    return
  }
  res.json((await exclusive('auto-apply dry run', () => processAutoApply(rec.id, { live: false }))) ?? autoApplies.get(rec.id))
})

/** Stage B: you pick one job that passed a dry run, and it is submitted for real. */
app.post('/api/auto-apply/:jobId/live-test', async (req, res) => {
  if (getSettings().paused) throw new Error('Automation is paused.')
  if (req.body?.confirm !== true) throw new Error('Confirm the live submission.')
  const rec = need(autoApplies.get(req.params.jobId), 'auto-apply record')
  if (rec.status !== 'dry_run_complete') throw new Error('Run a successful dry run for this job first.')
  logEvent('auto_apply', `Live test started by you: ${rec.title} at ${rec.company}`, { jobId: rec.jobId })
  res.json((await exclusive('auto-apply live test', () => processAutoApply(rec.id, { live: true, liveTest: true }))) ?? autoApplies.get(rec.id))
})

app.post('/api/auto-apply/:jobId/resolve', (req, res) => {
  res.json(resolveUnknown(req.params.jobId, req.body?.submitted === true))
})

// --- Emails and approvals ---------------------------------------------------------

app.get('/api/approvals', (_req, res) => {
  res.json({
    applications: applications.list({ status: 'pending_approval' }).map((a) => ({ ...a, job: jobs.get(a.jobId)?.job ?? null, resume: a.resumeId ? resumes.get(a.resumeId) : null })),
    emails: emails.list({ status: 'draft' }).map((e) => ({
      ...e,
      contact: contacts.get(e.contactId),
      job: jobs.get(applications.get(e.applicationId)?.jobId ?? '')?.job ?? null,
      attachment: emailAttachment(e)?.filename ?? null
    }))
  })
})

app.get('/api/emails', (_req, res) => {
  res.json(
    emails.list().map((e) => {
      const app = applications.get(e.applicationId)
      return { ...e, contact: contacts.get(e.contactId), title: app ? jobs.get(app.jobId)?.job.title : null, company: app ? jobs.get(app.jobId)?.job.company : null }
    })
  )
})

app.patch('/api/emails/:id', (req, res) => {
  const email = need(emails.get(req.params.id), 'email')
  if (email.status === 'sent') throw new Error('Sent emails cannot be edited.')
  res.json(
    emails.put({
      ...email,
      subject: typeof req.body?.subject === 'string' ? req.body.subject.slice(0, 200) : email.subject,
      body: typeof req.body?.body === 'string' ? req.body.body.slice(0, 10_000) : email.body
    })
  )
})

app.post('/api/emails/:id/approve', (req, res) => {
  const email = need(emails.get(req.params.id), 'email')
  if (email.status !== 'draft' && email.status !== 'failed') throw new Error('Only drafts can be approved.')
  logEvent('approved', `Email "${email.subject}" approved`, { applicationId: email.applicationId })
  res.json(emails.put({ ...email, status: 'approved', error: null }))
})

app.post('/api/emails/:id/cancel', (req, res) => {
  const email = need(emails.get(req.params.id), 'email')
  if (email.status === 'sent') throw new Error('Already sent.')
  res.json(emails.put({ ...email, status: 'cancelled' }))
})

app.post('/api/emails/:id/send', async (req, res) => {
  const email = need(emails.get(req.params.id), 'email')
  if (getSettings().paused) throw new Error('Automation is paused.')
  if (email.status === 'draft') emails.put({ ...email, status: 'approved' })
  res.json(await sendEmail(email.id))
})

app.post('/api/replies/check', async (_req, res) => {
  res.json({ added: await checkReplies() })
})

app.post('/api/tick', async (_req, res) => {
  await tick()
  res.json(engineStatus())
})

app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  res.status(err instanceof NotFoundError ? 404 : 400).json({ error: err.message })
})

const port = Number(process.env.PORT) || 4321
app.listen(port, '127.0.0.1', () => {
  console.log(`Job Finder running at http://localhost:${port}`)
  // Details left empty by an earlier upload are filled from the stored resume.
  const existing = loadResume()
  if (existing) prefillApplicant(existing)
  if (process.env.JOB_FINDER_NO_SCHEDULER !== '1') startScheduler()
})

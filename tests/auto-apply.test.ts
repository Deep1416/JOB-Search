import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FillInput, FillReport, FormSession } from '../src/apply.ts'
import type { JobRecord, Keyword, MasterResume, ScoredJob, Settings } from '../src/types.ts'

// Isolated database, no AI (jobs get a ready-made tailored resume). No real pages are opened.
const dir = mkdtempSync(join(tmpdir(), 'job-finder-auto-'))
process.env.JOB_FINDER_DATA_DIR = dir
delete process.env.OPENAI_API_KEY
delete process.env.ANTHROPIC_API_KEY

const db = await import('../src/db.ts')
const el = await import('../src/application-eligibility.ts')
const { saveResume } = await import('../src/finder.ts')
const { atsScore, masterToText } = await import('../src/ats.ts')
const { applyProposal } = await import('../src/tailor.ts')
const aa = await import('../src/auto-apply.ts')

afterAll(() => {
  db.closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

const HOUR = 3_600_000
const MASTER: MasterResume = {
  contact: { name: 'Asha Rao', email: 'asha@example.com', phone: '+91 90000 00000', location: 'Pune, India', links: [] },
  headline: 'Backend developer',
  summary: 'Backend developer with 3 years of experience.',
  skills: [{ category: 'Skills', items: Array.from({ length: 120 }, (_, i) => `tok${i + 1}`) }],
  experience: [{ company: 'Acme Corp', title: 'SDE I', location: 'Pune', start: 'Apr 2023', end: 'Present', bullets: ['Built services used by 500 teams.'] }],
  projects: [],
  education: [{ degree: 'B.Tech in Computer Science', institution: 'ITM', dates: '2019-2023', details: '' }],
  achievements: []
}
/** What the analysis is scored against: the structured resume. */
const RESUME = masterToText(MASTER)

/** Gives a job a tailored resume (by default identical in facts to the original) with a real PDF file. */
function withTailored(id: string, resume: MasterResume = { ...MASTER, headline: 'Backend Engineer (tailored)' }): void {
  const file = join(dir, `tailored-${id}.pdf`)
  writeFileSync(file, `%PDF-1.4\n${'tailored '.repeat(60)}`)
  db.resumes.put({ id: `r-${id}`, jobId: id, createdAt: Date.now(), resume, atsBefore: 0, atsAfter: 0, changes: [], warnings: [], files: { docx: join(dir, 'none.docx'), pdf: file } })
  const rec = db.jobs.get(id)!
  db.jobs.put({ ...rec, resumeId: `r-${id}` })
}

const DESCRIPTION = `We are hiring a Backend Engineer in Bengaluru. You need 2+ years of experience building services. ${'You will design, build and run production systems with the team. '.repeat(6)}`

/** One required keyword plus `preferred` others; the first `missing` preferred ones are not on the resume. */
function keywords(preferred: number, missing = 1, requiredMissing = false): Keyword[] {
  const list: Keyword[] = [{ term: requiredMissing ? 'cobol' : 'tok1', importance: 'required', inResume: !requiredMissing }]
  for (let i = 0; i < preferred; i++) {
    const absent = i < missing
    list.push({ term: absent ? `absent${i}` : `tok${i + 2}`, importance: 'preferred', inResume: !absent })
  }
  return list
}

let n = 0
function job(id: string, patch: Partial<ScoredJob> = {}, kw: Keyword[] = keywords(9)): JobRecord {
  n++
  const j: ScoredJob = {
    id,
    title: 'Backend Engineer',
    company: `Co ${id}`,
    location: 'Bengaluru, India',
    remote: false,
    url: `https://job-boards.greenhouse.io/co${id.replace(/\W/g, '')}/jobs/${10_000 + n}`,
    postedAt: Date.now() - HOUR,
    postedAtSource: 'employer',
    description: DESCRIPTION,
    source: 'Greenhouse',
    kind: 'career-page',
    roles: ['backend'],
    score: 80,
    matchedSkills: [],
    missingSkills: [],
    seniority: 'fit',
    ageHours: 1,
    isNew: true,
    ...patch
  }
  const analysis = { keywords: kw, atsScore: atsScore(kw, RESUME), matched: [], missing: [], suggestions: [], ai: true, analyzedAt: Date.now() }
  return { id, job: j, status: 'new', foundAt: Date.now(), analysis, resumeId: null }
}

const settings = (): Settings => db.getSettings()
const ctx = (patch: Partial<Parameters<typeof el.checkEligibility>[1]> = {}) => ({
  settings: settings(),
  resumeText: RESUME,
  yearsExperience: 3,
  hasResumeFile: true,
  duplicateOf: null,
  ...patch
})
const decide = (rec: JobRecord, patch = {}) => el.checkEligibility(rec, ctx(patch))

function setAuto(patch: Partial<Settings['autoApply']>, paused = false): void {
  const s = settings()
  // Marked as your own switch, so on/off and dry run are kept.
  db.saveSettings({ ...s, paused, autoApply: { ...s.autoApply, switchedAt: Date.now(), ...patch } })
}

/** A pretend employer form. */
function fakeForm(opts: { unresolved?: string[]; captcha?: boolean; confirm?: boolean; title?: string; signIn?: boolean } = {}) {
  const calls = { opened: 0, submitted: 0, closed: 0, filledWith: null as FillInput | null }
  let submitted = false
  const open = async (url: string): Promise<FormSession> => {
    calls.opened++
    return {
      url: () => (submitted && opts.confirm ? `${url}/confirmation` : url),
      text: async () => (submitted && opts.confirm ? 'Thank you for applying! Application ID: GH-4821' : `${opts.title ?? 'Backend Engineer'} at Co — Apply for this job`),
      fill: async (input): Promise<FillReport> => {
        calls.filledWith = input
        return { filled: ['firstName', 'lastName', 'email', 'Resume'], unresolved: opts.unresolved ?? [], resumeAttached: input.resumeFiles[0] ?? null, captcha: false, signIn: opts.signIn ?? false }
      },
      captcha: async () => opts.captcha ?? false,
      submit: async () => {
        calls.submitted++
        submitted = true
        return true
      },
      screenshot: async () => Buffer.from('png-bytes'),
      watchConfirmation: () => undefined,
      close: async () => {
        calls.closed++
      }
    }
  }
  return { open, calls }
}

/** Puts a job in the database and queues it the way the scheduler does. */
async function queued(id: string, patch: Partial<ScoredJob> = {}): Promise<string> {
  db.jobs.put(job(id, patch))
  withTailored(id)
  const record = await aa.checkJob(id)
  expect(record.reason).toBeNull()
  expect(record.status).toBe('queued')
  return id
}

beforeAll(() => {
  saveResume('Asha_Rao.pdf', RESUME, MASTER, undefined, Buffer.from(`%PDF-1.4\n${'resume '.repeat(60)}`))
  const s = settings()
  db.saveSettings({
    ...s,
    applicant: { ...s.applicant, firstName: 'Asha', lastName: 'Rao', email: 'asha@example.com', phone: '+91 90000 00000' },
    autoApply: { ...s.autoApply, enabled: true, dryRun: false, applicantDetailsApproved: true }
  })
})

describe('defaults', () => {
  it('start enabled and live, with the required limits', () => {
    const d = db.DEFAULT_SETTINGS.autoApply
    expect([d.enabled, d.dryRun, d.minAtsScore, d.maxApplicationsPerDay, d.jobMaxAgeHours, d.maxApplicationsPerCompanyPerDay]).toEqual([true, false, 40, 20, 24, 1])
    expect(d.requireApplicationApproval).toBe(false)
  })
})

describe('initial ATS score threshold (at least 40, unrounded)', () => {
  it('compares the exact score', () => {
    expect(el.meetsThreshold(39.9, 40)).toBe(false)
    expect(el.meetsThreshold(40, 40)).toBe(true)
    expect(el.meetsThreshold(40.1, 40)).toBe(true)
  })

  it('40 → eligible; 39 → blocked', () => {
    // 1 required (weight 2) + 8 preferred = 10; 6 preferred missing → 4/10.
    const at40 = decide(job('t', {}, keywords(8, 6)))
    expect(at40.verifiedAtsScore).toBe(40)
    expect(at40.eligible).toBe(true)
    const at39 = decide(job('t', {}, keywords(98, 61))) // 39/100
    expect(at39.verifiedAtsScore).toBe(39)
    expect(at39.eligible).toBe(false)
    expect(at39.reasons.join()).toMatch(/needs at least 40/)
  })

  it('39.6 (shown rounded as 40) → blocked: never rounded up to qualify', () => {
    const d = decide(job('t', {}, keywords(99, 61))) // 40/101 = 39.6
    expect(d.verifiedAtsScore).toBeLessThan(40)
    expect(d.eligible).toBe(false)
  })

  it('43 (the example) and 100 → eligible', () => {
    expect(decide(job('t', {}, keywords(98, 57))).verifiedAtsScore).toBe(43)
    expect(decide(job('t', {}, keywords(98, 57))).eligible).toBe(true)
    expect(decide(job('t', {}, keywords(9, 0))).eligible).toBe(true)
  })

  it('a missing required skill blocks the job whatever the score', () => {
    const kw = keywords(98, 0, true) // 98/100 with the required skill missing
    const d = decide(job('t', {}, kw))
    expect(d.verifiedAtsScore).toBe(98)
    expect(d.eligible).toBe(false)
    expect(d.reasons.join()).toMatch(/Missing required: cobol/)
  })

  it('does not trust a basic (non-AI) analysis', () => {
    const rec = job('t')
    const d = decide({ ...rec, analysis: { ...rec.analysis!, ai: false } })
    expect(d.eligible).toBe(false)
    expect(d.verifiedAtsScore).toBeNull()
  })
})

describe('posting time (last 24 hours, employer timestamp only)', () => {
  it('posted within 24 hours → eligible; 25 hours ago → blocked', () => {
    expect(decide(job('t', { postedAt: Date.now() - 23 * HOUR })).eligible).toBe(true)
    const old = decide(job('t', { postedAt: Date.now() - 25 * HOUR }))
    expect(old.eligible).toBe(false)
    expect(old.reasons.join()).toMatch(/must be within 24 h/)
  })

  it('missing or untrustworthy posting time → blocked', () => {
    expect(decide(job('t', { postedAtSource: undefined })).reasons.join()).toMatch(/cannot be verified/)
    expect(decide(job('t', { postedAtSource: 'updated' })).reasons.join()).toMatch(/last-updated/)
    expect(decide(job('t', { postedAtSource: 'board' })).reasons.join()).toMatch(/job board/)
    expect(decide(job('t', { postedAtSource: 'employer-date-only' })).reasons.join()).toMatch(/only a date/)
  })

  it("uses the employer's first-published time looked up for board listings", () => {
    const board = job('t', { postedAtSource: 'estimated', employerPostedAt: Date.now() - 2 * HOUR })
    expect(decide(board).eligible).toBe(true)
    expect(decide(job('t', { postedAtSource: 'estimated', employerPostedAt: null })).eligible).toBe(false)
  })
})

describe('India eligibility', () => {
  const remote = (location: string, description = DESCRIPTION) => decide(job('t', { location, remote: true, description }))

  it('remote US-only → blocked', () => {
    expect(remote('Remote - US only').reasons.join()).toMatch(/another region/)
    expect(remote('Remote', `${DESCRIPTION} Candidates must be authorized to work in the US.`).reasons.join()).toMatch(/work authorization/)
  })

  it('remote worldwide → eligible', () => {
    expect(remote('Worldwide').eligible).toBe(true)
    expect(remote('Remote', `${DESCRIPTION} This role is fully remote, work from anywhere.`).eligible).toBe(true)
  })

  it('remote open to India → eligible', () => {
    expect(remote('Remote - India').eligible).toBe(true)
    expect(remote('Remote', `${DESCRIPTION} We welcome candidates based in India.`).eligible).toBe(true)
  })

  it('a bare "Remote" is unclear: manual review, never assumed', () => {
    const d = remote('Remote')
    expect(d.eligible).toBe(false)
    expect(d.requiresManualReview).toBe(true)
    expect(d.reasons.join()).toMatch(/does not say it is open to applicants in India/)
    expect(remote('Remote - APAC').eligible).toBe(false)
  })

  it('respects onsite / hybrid / remote preferences and blocks relocation abroad', () => {
    setAuto({ allowIndiaOnsite: false })
    expect(decide(job('t')).reasons.join()).toMatch(/turned off/)
    setAuto({ allowIndiaOnsite: true })
    expect(decide(job('t', { description: `${DESCRIPTION} Relocation to Berlin is required.` })).reasons.join()).toMatch(/relocating to Berlin/)
    expect(decide(job('t', { location: 'London, UK' })).eligible).toBe(false)
  })

  it('does not read "contact us only" as a US restriction', () => {
    expect(decide(job('t', { description: `${DESCRIPTION} Recruiters: contact us only by email.` })).eligible).toBe(true)
  })
})

describe('qualifications and requirements', () => {
  it('required skill missing → blocked', () => {
    const d = decide(job('t', {}, keywords(12, 0, true)))
    expect(d.route).toBe('skip')
    expect(d.reasons.join()).toMatch(/Missing required: cobol/)
  })

  it('checks mandatory degrees and experience', () => {
    expect(el.requiredDegree("A Master's degree in Computer Science is required.")).toBe('master')
    expect(el.requiredDegree("Bachelor's degree or equivalent experience required.")).toBeNull()
    expect(decide(job('t', { description: `${DESCRIPTION} A Master's degree is required.` })).reasons.join()).toMatch(/master's degree/)
    expect(decide(job('t', { description: `${DESCRIPTION} A Bachelor's degree in CS is required.` })).eligible).toBe(true)
    expect(el.requiredYears('Requires 5+ years of experience with Node.js')).toBe(5)
    expect(decide(job('t', { description: DESCRIPTION.replace('2+ years', '6+ years') })).reasons.join()).toMatch(/Asks for 6\+ years/)
  })

  it('missing resume → blocked', () => {
    expect(decide(job('t'), { hasResumeFile: false }).reasons.join()).toMatch(/Upload your resume/)
  })

  it('needs your contact details, and uses notice period or CTC only if you allowed it', async () => {
    const s = settings()
    expect(decide(job('t'), { settings: { ...s, applicant: { ...s.applicant, phone: '' } } }).reasons.join()).toMatch(/missing: phone/)
    const { autoApplyValues } = await import('../src/apply.ts')
    const withCtc = { ...s, applicant: { ...s.applicant, expectedCtc: '20 LPA', noticePeriod: '30 days' } }
    expect(autoApplyValues({ ...withCtc, autoApply: { ...s.autoApply, applicantDetailsApproved: false } })).toMatchObject({ expectedCtc: '', noticePeriod: '', email: 'asha@example.com' })
    expect(autoApplyValues({ ...withCtc, autoApply: { ...s.autoApply, applicantDetailsApproved: true } })).toMatchObject({ expectedCtc: '20 LPA', noticePeriod: '30 days' })
  })

  it('duplicates, exclusions and unsupported forms', () => {
    expect(decide(job('t'), { duplicateOf: 'Backend Engineer at Co t' }).reasons.join()).toMatch(/Already applied/)
    setAuto({ excludedCompanies: ['co t'] })
    expect(decide(job('t')).reasons.join()).toMatch(/exclusion list/)
    setAuto({ excludedCompanies: [] })
    const linkedin = decide(job('t', { url: 'https://in.linkedin.com/jobs/view/123' }))
    expect(linkedin.requiresManualReview).toBe(true)
    setAuto({ platforms: { Greenhouse: false, Lever: true, Ashby: true } })
    expect(decide(job('t')).reasons.join()).toMatch(/Greenhouse is turned off/)
    setAuto({ platforms: { Greenhouse: true, Lever: true, Ashby: true } })
  })
})

describe('runtime gate (canAutoApply)', () => {
  const eligible = () => decide(job('t'))
  const state = { paused: false, usedToday: 0, usedTodayForCompany: 0 }

  it('global pause → blocked', () => {
    expect(el.canAutoApply(eligible(), { ...settings(), paused: true }, { ...state, paused: true }).reason).toMatch(/paused/)
  })

  it('daily limit reached → blocked, and never above 20', () => {
    expect(el.canAutoApply(eligible(), settings(), { ...state, usedToday: 20 }).reason).toMatch(/Daily limit/)
    const s = settings()
    expect(el.canAutoApply(eligible(), { ...s, autoApply: { ...s.autoApply, maxApplicationsPerDay: 50 } }, { ...state, usedToday: 20 }).ok).toBe(false)
    expect(el.canAutoApply(eligible(), settings(), { ...state, usedTodayForCompany: 1 }).reason).toMatch(/this company today/)
  })

  it('dry run or off → nothing submitted', () => {
    const s = settings()
    expect(el.canAutoApply(eligible(), { ...s, autoApply: { ...s.autoApply, dryRun: true } }, state).ok).toBe(false)
    expect(el.canAutoApply(eligible(), { ...s, autoApply: { ...s.autoApply, enabled: false } }, state).ok).toBe(false)
    expect(el.canAutoApply(eligible(), s, state).ok).toBe(true)
  })

  it('counts the day in India time', () => {
    const t = Date.UTC(2026, 10, 17, 19, 0) // 00:30 on 18 Nov in India
    expect(new Date(aa.istDayStart(t)).toISOString()).toBe('2026-11-17T18:30:00.000Z')
  })
})

describe('duplicates', () => {
  it('finds the same vacancy across listings', () => {
    const a = aa.vacancyKeys({ company: 'Acme Pvt Ltd', title: 'Backend Engineer', url: 'https://job-boards.greenhouse.io/acme/jobs/42?utm=x', links: [] })
    const b = aa.vacancyKeys({ company: 'Acme', title: 'Backend Engineer', url: 'https://in.linkedin.com/jobs/view/9', links: ['https://boards.greenhouse.io/acme/jobs/42'] })
    expect(a).toContain('req:greenhouse:42')
    expect(b).toContain('req:greenhouse:42')
  })

  it('duplicate job → blocked', async () => {
    db.jobs.put(job('dup-a', { company: 'Dupco', url: 'https://job-boards.greenhouse.io/dupco/jobs/77' }))
    db.applications.put({ id: 'app-dup', jobId: 'dup-a', resumeId: null, status: 'applied', createdAt: 0, appliedAt: 0, updatedAt: 0, notes: '' })
    const b = db.jobs.put(job('dup-b', { company: 'Dupco', url: 'https://in.linkedin.com/jobs/view/5', links: ['https://job-boards.greenhouse.io/dupco/jobs/77'] }))
    expect(aa.findDuplicate(b)).toMatch(/Dupco/)
    expect((await aa.checkJob('dup-b')).status).toBe('skipped')
  })

  it('queues only one of two listings of the same vacancy', async () => {
    db.jobs.put(job('twin-a', { company: 'Twin', url: 'https://job-boards.greenhouse.io/twin/jobs/88' }))
    db.jobs.put(job('twin-b', { company: 'Twin', url: 'https://jobs.example.com/x', links: ['https://boards.greenhouse.io/twin/jobs/88'] }))
    const statuses = [(await aa.checkJob('twin-a')).status, (await aa.checkJob('twin-b')).status]
    expect(statuses.sort()).toEqual(['queued', 'skipped'])
    expect(db.autoApplies.get('twin-b')?.reason).toMatch(/Same vacancy/)
    db.autoApplies.transition('twin-a', ['queued'], 'skipped')
  })

  it('claims a job atomically', async () => {
    const id = await queued('claim')
    expect(db.autoApplies.transition(id, ['queued'], 'verifying')).toBe(true)
    expect(db.autoApplies.transition(id, ['queued'], 'verifying')).toBe(false)
    db.autoApplies.transition(id, ['verifying'], 'skipped')
  })
})

describe('auto-apply runs (mocked employer pages)', () => {
  it('dry run fills the form and stops before Submit', async () => {
    const id = await queued('dry')
    const form = fakeForm({ confirm: true })
    const rec = await aa.processAutoApply(id, { live: false, open: form.open })
    expect(rec?.status).toBe('dry_run_complete')
    expect(rec?.dryRun).toBe(true)
    expect(form.calls.submitted).toBe(0)
    expect(form.calls.filledWith?.resumeFiles[0]).toMatch(/tailored-dry\.pdf$/)
    expect(rec?.resume?.kind).toBe('tailored')
    expect(rec?.tailoredAtsScore).toBeCloseTo(rec!.atsScore!, 5)
    expect(db.applications.get(rec!.applicationId!)?.status).toBe('pending_approval')
  })

  it('submission confirmed → submitted, proof saved, application applied', async () => {
    const id = await queued('ok')
    const form = fakeForm({ confirm: true })
    const rec = await aa.processAutoApply(id, { live: true, open: form.open, confirmWaitMs: 50 })
    expect(rec?.status).toBe('submitted')
    expect(rec?.confirmation).toBe('GH-4821')
    expect(rec?.history.map((h) => h.status)).toEqual(expect.arrayContaining(['verifying', 'preparing_resume', 'opening_application', 'filling_form', 'submitting', 'submitted']))
    expect(form.calls.submitted).toBe(1)
    const app = db.applications.get(rec!.applicationId!)!
    expect(app.status).toBe('applied')
    expect(app.attachments?.[0].kind).toBe('confirmation')
  })

  it('outcome unknown → counted toward the limit, never retried', async () => {
    const id = await queued('unk')
    const form = fakeForm({ confirm: false })
    const rec = await aa.processAutoApply(id, { live: true, open: form.open, confirmWaitMs: 50 })
    expect(rec?.status).toBe('submission_unknown')
    expect(rec?.reason).toMatch(/the page then showed: "Backend Engineer at Co/)
    expect(rec?.proofId).toBeTruthy()
    expect(db.applications.get(rec!.applicationId!)?.status).toBe('approved')
    expect(await aa.processAutoApply(id, { live: true, open: form.open })).toBeNull()
    expect(form.calls.submitted).toBe(1)
    expect(aa.usedToday()).toBe(2) // 'ok' and this one
  })

  it('unanswered custom question → manual review, nothing submitted', async () => {
    const id = await queued('quest')
    const form = fakeForm({ unresolved: ['Will you require visa sponsorship?'] })
    const rec = await aa.processAutoApply(id, { live: true, open: form.open })
    expect(rec?.status).toBe('manual_review')
    expect(rec?.reason).toMatch(/visa sponsorship/)
    expect(form.calls.submitted).toBe(0)
  })

  it('CAPTCHA detected → manual review', async () => {
    const id = await queued('captcha')
    const form = fakeForm({ captcha: true })
    const rec = await aa.processAutoApply(id, { live: true, open: form.open })
    expect(rec?.status).toBe('manual_review')
    expect(rec?.reason).toMatch(/CAPTCHA/)
    expect(form.calls.submitted).toBe(0)
  })

  it('sign-in or verification code (MFA) → manual review', async () => {
    const id = await queued('mfa')
    const rec = await aa.processAutoApply(id, { live: true, open: fakeForm({ signIn: true }).open })
    expect(rec?.status).toBe('manual_review')
    expect(rec?.reason).toMatch(/sign in/)
  })

  it('wrong page → manual review', async () => {
    const id = await queued('wrong')
    expect((await aa.processAutoApply(id, { live: true, open: fakeForm({ title: 'Head of Marketing' }).open }))?.status).toBe('manual_review')
  })

  it('global pause → nothing opened or submitted', async () => {
    const id = await queued('pause')
    setAuto({}, true)
    const form = fakeForm({ confirm: true })
    expect(await aa.autoApplyStep({ open: form.open })).toBeNull()
    expect(await aa.processAutoApply(id, { live: true, open: form.open })).toBeNull()
    expect(form.calls.opened).toBe(0)
    expect(db.autoApplies.get(id)?.status).toBe('queued')
    setAuto({}, false)
    db.autoApplies.transition(id, ['queued'], 'skipped')
  })

  it('daily limit reached → stays queued, nothing opened', async () => {
    const id = await queued('limit')
    setAuto({ maxApplicationsPerDay: 2 }) // two already count today
    const form = fakeForm({ confirm: true })
    expect(await aa.autoApplyStep({ open: form.open })).toBeNull()
    expect(form.calls.opened).toBe(0)
    expect(db.autoApplies.get(id)?.status).toBe('queued')
    setAuto({ maxApplicationsPerDay: 20 })
    db.autoApplies.transition(id, ['queued'], 'skipped')
  })

  it('with "approve each application" on, waits for your approval', async () => {
    const id = await queued('approve')
    setAuto({ requireApplicationApproval: true })
    const form = fakeForm({ confirm: true })
    const rec = await aa.processAutoApply(id, { live: true, open: form.open })
    expect(rec?.status).toBe('queued')
    expect(form.calls.opened).toBe(0)
    setAuto({ requireApplicationApproval: false })
    db.autoApplies.transition(id, ['queued'], 'skipped')
  })

  it('off → does nothing', async () => {
    setAuto({ enabled: false })
    const form = fakeForm()
    expect(await aa.autoApplyStep({ open: form.open })).toBeNull()
    expect(form.calls.opened).toBe(0)
    setAuto({ enabled: true })
  })

  it('application restart → safe state restoration', () => {
    const now = Date.now()
    const base = db.autoApplies.get('ok')!
    db.autoApplies.put({ ...base, id: 'mid-submit', jobId: 'mid-submit', status: 'submitting', history: [], createdAt: now })
    db.autoApplies.put({ ...base, id: 'mid-fill', jobId: 'mid-fill', status: 'filling_form', history: [], createdAt: now })
    db.autoApplies.put({ ...base, id: 'mid-verify', jobId: 'mid-verify', status: 'verifying', history: [], createdAt: now })
    expect(aa.recoverAutoApply()).toBe(3)
    expect(db.autoApplies.get('mid-submit')?.status).toBe('submission_unknown')
    expect(db.autoApplies.get('mid-fill')?.status).toBe('queued')
    expect(db.autoApplies.get('mid-verify')?.status).toBe('queued')
  })
})

describe('tailored resume (required, verified)', () => {
  it('reverts a summary that invents years of experience', () => {
    const { resume, warnings } = applyProposal(MASTER, {
      headline: 'Senior Backend Engineer', summary: 'Backend developer with 6 years of experience.', skills: MASTER.skills,
      experience: [], projects: [], addedKeywords: [], changes: []
    })
    expect(resume.summary).toBe(MASTER.summary)
    expect(warnings.join()).toMatch(/numbers not in your resume \(6\)/)
  })

  it('rejects a tailored resume with new numbers, skills or changed facts', () => {
    expect(aa.verifyTailored(MASTER, { ...MASTER, summary: 'Backend developer with 8 years of experience.' })).toMatch(/numbers not in your resume \(8\)/)
    expect(aa.verifyTailored(MASTER, { ...MASTER, skills: [{ category: 'x', items: ['Kubernetes'] }] })).toMatch(/Kubernetes/)
    expect(aa.verifyTailored(MASTER, { ...MASTER, experience: [{ ...MASTER.experience[0], title: 'Senior SDE' }] })).toMatch(/differ/)
    expect(aa.verifyTailored(MASTER, { ...MASTER, headline: 'Backend engineer focused on services', summary: 'Builds backend services; 3 years of experience.' })).toBeNull()
  })

  it('never submits with a tailored resume that fails the check (manual review)', async () => {
    db.jobs.put(job('fake-cv'))
    withTailored('fake-cv', { ...MASTER, summary: 'Backend developer with 9 years of experience.' })
    expect((await aa.checkJob('fake-cv')).status).toBe('queued')
    const form = fakeForm({ confirm: true })
    const rec = await aa.processAutoApply('fake-cv', { live: true, open: form.open })
    expect(rec?.status).toBe('manual_review')
    expect(rec?.reason).toMatch(/failed the factual check/)
    expect(form.calls.opened).toBe(0)
  })

  it('never falls back to the untailored original', async () => {
    db.jobs.put(job('no-cv'))
    expect((await aa.checkJob('no-cv')).status).toBe('queued')
    const form = fakeForm({ confirm: true })
    const rec = await aa.processAutoApply('no-cv', { live: true, open: form.open })
    expect(rec?.status).toBe('manual_review')
    expect(rec?.reason).toMatch(/Tailoring needs OPENAI_API_KEY/)
    expect(form.calls.opened).toBe(0)
  })

  it('records the original and tailored scores for a submitted application', async () => {
    const id = 'scores'
    db.jobs.put(job(id, {}, keywords(98, 57))) // 43, like the example
    // The tailored resume honestly surfaces tok60 (already in the original skills) in the headline: the score stays honest.
    withTailored(id, { ...MASTER, headline: 'Backend developer: tok60' })
    expect((await aa.checkJob(id)).status).toBe('queued')
    const rec = await aa.processAutoApply(id, { live: true, open: fakeForm({ confirm: true }).open, confirmWaitMs: 50 })
    expect(rec?.status).toBe('submitted')
    expect(rec?.atsScore).toBe(43)
    expect(rec?.tailoredAtsScore).toBe(43)
    expect(rec?.history.some((h) => /ATS 43% → 43%/.test(h.detail))).toBe(true)
  })
})

describe('recovery after problems before Submit', () => {
  const MIN = 60_000

  it('a temporary problem is rechecked and queued again after its wait, then submitted', async () => {
    const id = await queued('temp')
    const first = await aa.processAutoApply(id, { live: true, open: fakeForm({ title: 'Something else entirely' }).open })
    expect(first?.status).toBe('manual_review')
    expect(first?.issue).toBe('temporary')
    expect(first?.retryAt).toBeGreaterThan(Date.now() + 29 * MIN)
    await aa.evaluateAutoApply(Date.now() + 10 * MIN)
    expect(db.autoApplies.get(id)?.status).toBe('manual_review') // still waiting
    await aa.evaluateAutoApply(Date.now() + 31 * MIN)
    const again = db.autoApplies.get(id)!
    expect(again.status).toBe('queued')
    expect(again.autoRetries).toBe(1)
    const done = await aa.processAutoApply(id, { live: true, open: fakeForm({ confirm: true }).open, confirmWaitMs: 50 })
    expect(done?.status).toBe('submitted')
  })

  it('a job that is no longer eligible at the recheck is not queued again', async () => {
    const id = await queued('temp-stale')
    await aa.processAutoApply(id, { live: true, open: fakeForm({ title: 'Something else entirely' }).open })
    const rec = db.jobs.get(id)!
    db.jobs.put({ ...rec, job: { ...rec.job, postedAt: Date.now() - 30 * HOUR } }) // now too old
    await aa.evaluateAutoApply(Date.now() + 31 * MIN)
    const after = db.autoApplies.get(id)!
    expect(after.status).toBe('skipped')
    expect(after.reason).toMatch(/must be within 24 h/)
    expect(after.autoRetries ?? 0).toBe(0)
  })

  it('problems that need you, or rules that failed, are never retried', async () => {
    const id = await queued('needs-you')
    expect((await aa.processAutoApply(id, { live: true, open: fakeForm({ captcha: true }).open }))?.issue).toBe('needs_you')
    await aa.evaluateAutoApply(Date.now() + 24 * HOUR)
    expect(db.autoApplies.get(id)?.status).toBe('manual_review')
    const unsupported = { ...db.autoApplies.get(id)!, issue: 'ineligible' as const }
    expect(aa.retryDue(unsupported, Date.now() + 24 * HOUR)).toBe(false)
  })

  it('never retries once Submit was pressed, and stops after 3 automatic retries', () => {
    const base = { ...db.autoApplies.get('temp')!, status: 'manual_review' as const, issue: 'temporary' as const, retryAt: 0, submittedAt: null, autoRetries: 0 }
    expect(aa.retryDue({ ...base, history: [] })).toBe(true)
    expect(aa.retryDue({ ...base, history: [{ at: 0, status: 'submitting', detail: '' }] })).toBe(false)
    expect(aa.retryDue({ ...base, history: [], submittedAt: 1 })).toBe(false)
    expect(aa.retryDue({ ...base, history: [], autoRetries: 3 })).toBe(false)
    expect(aa.retryDue({ ...base, history: [], status: 'submission_unknown' })).toBe(false)
  })

  it('records saved before this change are classified from their reason', () => {
    const legacy = { ...db.autoApplies.get('temp')!, status: 'manual_review' as const, issue: undefined, retryAt: undefined, autoRetries: undefined, submittedAt: null, history: [] }
    expect(aa.retryDue({ ...legacy, reason: 'The application page does not show this job title and company' })).toBe(true)
    expect(aa.retryDue({ ...legacy, reason: 'Questions need your answer: Why us?' })).toBe(false)
  })
})

describe('helpers', () => {
  it('recognises the job page when the company name is shortened', () => {
    const url = 'https://jobs.ashbyhq.com/sarvam/fa96b55d-0c77-423d-8eef-f579c8496adb/application'
    expect(aa.pageMatchesJob('SDE2 - Full Stack @ Sarvam\nSDE2 - Full Stack | Bengaluru', url, { title: 'SDE2 - Full Stack', company: 'Sarvam AI' })).toBe(true)
    expect(aa.pageMatchesJob('SDE2 - Full Stack @ Razorpay', 'https://jobs.ashbyhq.com/razorpay/x', { title: 'SDE2 - Full Stack', company: 'Sarvam AI' })).toBe(false)
    expect(aa.pageMatchesJob('Head of Marketing @ Sarvam', url, { title: 'SDE2 - Full Stack', company: 'Sarvam AI' })).toBe(false)
  })

  it('accepts only real PDF and DOCX resume files', () => {
    const pdf = join(dir, 'a.pdf')
    const fake = join(dir, 'b.pdf')
    writeFileSync(pdf, `%PDF-1.7\n${'x'.repeat(300)}`)
    writeFileSync(fake, 'x'.repeat(300))
    expect(aa.validResumeFile(pdf)).toBe(true)
    expect(aa.validResumeFile(fake)).toBe(false)
    expect(aa.validResumeFile(join(dir, 'missing.pdf'))).toBe(false)
  })

  it('reads old settings names; keeps on/off only if you switched it yourself', () => {
    db.kvSet('settings', { ...settings(), autoApply: { enabled: false, mode: 'dry_run', dryRun: true, captureProof: false, maxApplicationsPerCompany: 2, minAtsScoreExclusive: 95, useOriginalResumeOnTailoringFailure: true } })
    const s = settings().autoApply
    expect([s.enabled, s.dryRun, s.captureSubmissionProof, s.maxApplicationsPerCompanyPerDay, s.maxApplicationsPerDay, s.minAtsScore]).toEqual([true, false, false, 2, 20, 40])
    expect('useOriginalResumeOnTailoringFailure' in s).toBe(false)
    db.kvSet('settings', { ...settings(), autoApply: { ...s, enabled: false, switchedAt: Date.now() } })
    expect(settings().autoApply.enabled).toBe(false)
  })
})

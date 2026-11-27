import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { FormSession } from '../src/apply.ts'
import type { JobRecord, Keyword, MasterResume } from '../src/types.ts'

// A fresh install: no saved settings. Mocked employer pages only; nothing real is opened.
const dir = mkdtempSync(join(tmpdir(), 'job-finder-startup-'))
process.env.JOB_FINDER_DATA_DIR = dir
delete process.env.OPENAI_API_KEY
delete process.env.ANTHROPIC_API_KEY

const db = await import('../src/db.ts')
const { saveResume } = await import('../src/finder.ts')
const { atsScore, masterToText } = await import('../src/ats.ts')
const aa = await import('../src/auto-apply.ts')
const engine = await import('../src/engine.ts')

afterAll(() => {
  db.closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

const MASTER: MasterResume = {
  contact: { name: 'Ravi Kumar', email: 'ravi@example.com', phone: '+91 90000 00001', location: 'Pune, India', links: [] },
  headline: 'Backend developer',
  summary: 'Backend developer with 3 years of experience.',
  skills: [{ category: 'Skills', items: Array.from({ length: 12 }, (_, i) => `tok${i + 1}`) }],
  experience: [],
  projects: [],
  education: [],
  achievements: []
}
const RESUME = masterToText(MASTER)
const KW: Keyword[] = [{ term: 'tok1', importance: 'required', inResume: true }, ...Array.from({ length: 10 }, (_, i) => ({ term: `tok${i + 2}`, importance: 'preferred' as const, inResume: true }))]

let n = 0
/** A fresh, analyzed job with a verified tailored resume ready (no AI in tests). */
function put(id: string, location = 'Pune, India'): JobRecord {
  n++
  const file = join(dir, `cv-${id}.pdf`)
  writeFileSync(file, `%PDF-1.4\n${'tailored '.repeat(60)}`)
  db.resumes.put({ id: `r-${id}`, jobId: id, createdAt: Date.now(), resume: { ...MASTER, headline: 'Backend engineer' }, atsBefore: 100, atsAfter: 100, changes: [], warnings: [], files: { docx: join(dir, 'none.docx'), pdf: file } })
  return db.jobs.put({
    id,
    status: 'new',
    foundAt: Date.now(),
    resumeId: `r-${id}`,
    analysis: { keywords: KW, atsScore: atsScore(KW, RESUME), matched: [], missing: [], suggestions: [], ai: true, analyzedAt: Date.now() },
    job: {
      id, title: 'Backend Engineer', company: `Startco ${id}`, location, remote: false,
      url: `https://job-boards.greenhouse.io/startco${id.replace(/\W/g, '')}/jobs/${20_000 + n}`,
      postedAt: Date.now() - 3_600_000, postedAtSource: 'employer',
      description: `Backend Engineer. 2+ years of experience. ${'Build and run services. '.repeat(20)}`,
      source: 'Greenhouse', kind: 'career-page', roles: ['backend'], score: 90, matchedSkills: [], missingSkills: [], seniority: 'fit', ageHours: 1, isNew: true
    }
  })
}

/** A pretend employer form; `onFill` runs while the form is being filled. */
function form(opts: { onFill?: () => void } = {}) {
  const calls = { opened: 0, submitted: 0 }
  const open = async (url: string): Promise<FormSession> => {
    let sent = false
    calls.opened++
    return {
      url: () => (sent ? `${url}/confirmation` : url),
      text: async () => (sent ? 'Thank you for applying!' : 'Backend Engineer at Startco — Apply'),
      fill: async (input) => {
        opts.onFill?.()
        return { filled: ['email', 'Resume'], unresolved: [], resumeAttached: input.resumeFiles[0] ?? null, captcha: false, signIn: false }
      },
      captcha: async () => false,
      submit: async () => {
        calls.submitted++
        sent = true
        return true
      },
      screenshot: async () => Buffer.from('png'),
      watchConfirmation: () => undefined,
      close: async () => undefined
    }
  }
  return { open, calls }
}

const step = (f: ReturnType<typeof form>) => aa.autoApplyStep({ open: f.open, confirmWaitMs: 20 })
const setPaused = (paused: boolean) => db.saveSettings({ ...db.getSettings(), paused })

beforeAll(() => {
  saveResume('Ravi_Kumar.pdf', RESUME, MASTER, undefined, Buffer.from(`%PDF-1.4\n${'resume '.repeat(60)}`))
  const s = db.getSettings()
  // Only contact details are set: no auto-apply switch is touched.
  db.saveSettings({ ...s, applicant: { ...s.applicant, firstName: 'Ravi', lastName: 'Kumar', email: 'ravi@example.com', phone: '+91 90000 00001' } })
})

describe('automatic startup', () => {
  it('is on and live with no action from you', () => {
    const s = db.getSettings()
    expect(s.autoApply.enabled).toBe(true)
    expect(s.autoApply.dryRun).toBe(false)
    expect(aa.liveMode(s)).toBe(true)
  })

  it('qualifying jobs skip the approval queue and are submitted on the next cycle', async () => {
    put('boot')
    put('abroad', 'London, UK')
    await engine.processNewJobs()
    expect(db.applications.list({ jobId: 'boot' })).toHaveLength(0) // not sent to Approvals
    expect(db.applications.list({ jobId: 'abroad' })[0]?.status).toBe('pending_approval') // the old flow for the rest
    const f = form()
    const rec = await step(f)
    expect(rec?.jobId).toBe('boot')
    expect(rec?.status).toBe('submitted')
    expect(db.applications.get(rec!.applicationId!)?.status).toBe('applied')
    expect(f.calls.submitted).toBe(1)
  })

  it('starts one scheduler only, and recovers interrupted work once', () => {
    const base = db.autoApplies.get('boot')!
    db.autoApplies.put({ ...base, id: 'cut', jobId: 'cut', status: 'submitting', history: [] })
    const stop = engine.startScheduler()
    const again = engine.startScheduler()
    stop()
    again()
    expect(db.autoApplies.get('cut')?.status).toBe('submission_unknown')
    expect(db.events.list().filter((e) => /Recovered/.test(e.detail))).toHaveLength(1)
  })

  it('never resubmits a job after a restart', async () => {
    aa.recoverAutoApply()
    const f = form()
    await step(f)
    expect(f.calls.submitted).toBe(0)
    expect(db.autoApplies.get('boot')?.status).toBe('submitted')
  })
})

describe('pause', () => {
  it('a pause during filling puts the job back in the queue before Submit; resume submits it', async () => {
    put('mid')
    const f = form({ onFill: () => setPaused(true) })
    const rec = await step(f)
    expect(rec?.status).toBe('queued')
    expect(f.calls.submitted).toBe(0)
    expect(db.getSettings().paused).toBe(true) // never resumed for you
    expect(await step(form())).toBeNull()
    setPaused(false)
    const again = await step(form())
    expect(again?.jobId).toBe('mid')
    expect(again?.status).toBe('submitted')
  })
})

describe('daily limit', () => {
  it('stops at 20 attempts per India day, counting unknown outcomes', async () => {
    for (let i = 0; i < 25; i++) put(`d${i}`)
    let submitted = 0
    for (let i = 0; i < 25; i++) if ((await step(form()))?.status === 'submitted') submitted++
    // 'boot', 'mid' and 'cut' (unknown) already count today.
    expect(aa.usedToday()).toBe(20)
    expect(submitted).toBe(17)
    expect(db.autoApplies.list({ status: 'queued' }).length).toBe(8)
    expect(aa.autoApplyStats().blockers).toEqual(expect.arrayContaining([expect.stringMatching(/OPENAI_API_KEY/)]))
  })
})

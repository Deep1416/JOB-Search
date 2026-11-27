import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { FillInput, FormSession } from '../src/apply.ts'
import type { JobRecord, Keyword, MasterResume, ScoredJob, TailoredResume } from '../src/types.ts'

// Isolated database. The AI key is a dummy: the tailoring call itself is replaced below, nothing is sent anywhere.
const dir = mkdtempSync(join(tmpdir(), 'job-finder-manual-'))
process.env.JOB_FINDER_DATA_DIR = dir
process.env.OPENAI_API_KEY = 'test-key'
delete process.env.ANTHROPIC_API_KEY

/** How the fake tailoring behaves: produce an honest resume, fail, or add a skill that is not in the original. */
const fake = { mode: 'ok' as 'ok' | 'fail' | 'invent', calls: 0, delayMs: 30 }
vi.mock('../src/tailor.ts', async () => {
  const { atsScore, masterToText } = await import('../src/ats.ts')
  const { DATA_DIR, newId } = await import('../src/db.ts')
  return {
    ATS_TARGET: 80,
    applyProposal: () => {
      throw new Error('not used')
    },
    tailorResume: async (master: MasterResume, job: ScoredJob, analysis: { keywords: Keyword[] }): Promise<TailoredResume> => {
      fake.calls++
      await new Promise((r) => setTimeout(r, fake.delayMs))
      if (fake.mode === 'fail') throw new Error('OpenAI API error: 503 Service Unavailable')
      const resume: MasterResume =
        fake.mode === 'invent'
          ? { ...master, skills: [...master.skills, { category: 'Cloud', items: ['Kubernetes'] }] }
          : { ...master, headline: `Backend developer for ${job.company}` }
      const id = newId()
      const pdf = join(DATA_DIR, `Deependra_Rajput_${job.company}_${id.slice(0, 8)}.pdf`)
      const docx = pdf.replace(/\.pdf$/, '.docx')
      writeFileSync(pdf, `%PDF-1.4\n${'tailored '.repeat(60)}${job.company}`)
      writeFileSync(docx, `PK${'tailored '.repeat(60)}`)
      return {
        id, jobId: job.id, createdAt: Date.now(), resume,
        atsBefore: atsScore(analysis.keywords, masterToText(master)), atsAfter: atsScore(analysis.keywords, masterToText(resume)),
        changes: ['Rewrote the headline'], warnings: [], files: { docx, pdf }
      }
    }
  }
})

const db = await import('../src/db.ts')
const { loadResume, resumeFileName, saveResume } = await import('../src/finder.ts')
const { atsScore, masterToText } = await import('../src/ats.ts')
const tailoring = await import('../src/tailoring.ts')
const { autofillApplication } = await import('../src/apply.ts')
const aa = await import('../src/auto-apply.ts')

afterAll(() => {
  db.closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

const MASTER: MasterResume = {
  contact: { name: 'Deependra Rajput', email: 'deependra@example.com', phone: '+91 90000 00002', location: 'Gwalior, India', links: [] },
  headline: 'Full stack developer',
  summary: 'Full stack developer with 3 years of experience.',
  skills: [{ category: 'Skills', items: ['React', 'Node.js', 'TypeScript'] }],
  experience: [],
  projects: [],
  education: [],
  achievements: []
}

/** 1 required + 9 preferred keywords, most missing: an initial ATS score of 20. */
const LOW: Keyword[] = [
  { term: 'React', importance: 'required', inResume: true },
  ...['Go', 'Rust', 'Kafka', 'gRPC', 'Terraform', 'Scala', 'Elixir', 'Haskell'].map((term) => ({ term, importance: 'preferred' as const, inResume: false }))
]

let n = 0
function job(id: string, patch: Partial<ScoredJob> = {}, keywords: Keyword[] = LOW): JobRecord {
  n++
  return db.jobs.put({
    id, status: 'shortlisted', foundAt: Date.now(), resumeId: null,
    analysis: { keywords, atsScore: atsScore(keywords, masterToText(MASTER)), matched: [], missing: [], suggestions: [], ai: true, analyzedAt: Date.now() },
    job: {
      id, title: 'SDE 2', company: `HighLevel${n}`, location: 'Bengaluru, India', remote: false,
      url: `https://job-boards.greenhouse.io/highlevel${n}/jobs/${30_000 + n}`, postedAt: Date.now() - 3_600_000, postedAtSource: 'employer',
      description: `SDE 2. 2+ years of experience. ${'Build product features. '.repeat(20)}`, source: 'Greenhouse', kind: 'career-page',
      roles: ['sde'], score: 30, matchedSkills: [], missingSkills: [], seniority: 'fit', ageHours: 1, isNew: false, ...patch
    }
  })
}

function application(jobId: string) {
  return db.applications.put({ id: `app-${jobId}`, jobId, resumeId: null, status: 'approved', createdAt: Date.now(), appliedAt: null, updatedAt: Date.now(), notes: '' })
}

/** A pretend employer form for "Open form & autofill". */
function form() {
  const calls = { filledWith: null as FillInput | null, submitted: 0 }
  const open = async (url: string): Promise<FormSession> => ({
    url: () => url,
    text: async () => 'SDE 2 at HighLevel',
    fill: async (input) => {
      calls.filledWith = input
      return { filled: ['firstName', 'email', 'Resume'], unresolved: ['Why do you want to join HighLevel?'], resumeAttached: input.resumeFiles[0] ?? null, captcha: false, signIn: false }
    },
    captcha: async () => false,
    submit: async () => {
      calls.submitted++
      return true
    },
    screenshot: async () => null,
    watchConfirmation: () => undefined,
    close: async () => undefined
  })
  return { open, calls }
}

beforeAll(async () => {
  saveResume('Deependra_Rajput.docx', masterToText(MASTER), MASTER, undefined, Buffer.from(`PK${'original '.repeat(60)}`))
  const s = db.getSettings()
  db.saveSettings({ ...s, applicant: { ...s.applicant, firstName: 'Deependra', lastName: 'Rajput', email: 'deependra@example.com', phone: '+91 90000 00002' } })
})

describe('tailored resumes for manual applications', () => {
  it('opening an application starts tailoring in the background, at any ATS score', async () => {
    job('low')
    expect(db.jobs.get('low')!.analysis!.atsScore).toBe(20) // below the auto-apply minimum of 40
    const status = tailoring.ensureTailored('low')
    expect(status.state).toBe('generating')
    const t = await tailoring.waitForTailored('low')
    expect(t.verified).toBe(true)
    expect(t.sourceVersion).toBe(loadResume()!.uploadedAt)
    expect(tailoring.tailoringStatus('low').state).toBe('ready')
    expect(db.jobs.get('low')!.resumeId).toBe(t.id)
  })

  it('reuses a current tailored resume, and never runs two generations for one job', async () => {
    const before = fake.calls
    expect(tailoring.ensureTailored('low').state).toBe('ready')
    expect(fake.calls).toBe(before)
    job('busy')
    tailoring.ensureTailored('busy')
    tailoring.ensureTailored('busy')
    await Promise.all([tailoring.waitForTailored('busy'), tailoring.waitForTailored('busy')])
    expect(fake.calls).toBe(before + 1)
  })

  it('a new upload of your resume makes old versions outdated; they are kept, and a new one is made', async () => {
    const old = db.jobs.get('low')!.resumeId!
    await new Promise((r) => setTimeout(r, 5))
    saveResume('Deependra_Rajput.docx', masterToText(MASTER), MASTER, undefined, Buffer.from(`PK${'updated '.repeat(60)}`))
    expect(tailoring.tailoringStatus('low').state).toBe('outdated')
    expect(tailoring.currentTailored('low')).toBeNull()
    const fresh = await tailoring.waitForTailored('low')
    expect(fresh.id).not.toBe(old)
    expect(db.resumes.get(old)).not.toBeNull()
    expect(existsSync(db.resumes.get(old)!.files.pdf!)).toBe(true)
  })

  it('a failure is reported, not retried on every open, and never swapped for the original silently', async () => {
    job('broken')
    fake.mode = 'fail'
    await expect(tailoring.waitForTailored('broken')).rejects.toThrow(/503/)
    const status = tailoring.tailoringStatus('broken')
    expect(status.state).toBe('failed')
    expect(status.error).toMatch(/503/)
    const calls = fake.calls
    expect(tailoring.ensureTailored('broken').state).toBe('failed') // opening again does not loop
    expect(fake.calls).toBe(calls)
    await expect(tailoring.resumeForAutofill('broken', false)).rejects.toBeInstanceOf(tailoring.TailoringError)
    const original = await tailoring.resumeForAutofill('broken', true) // only when you choose it
    expect(original.kind).toBe('original')
    fake.mode = 'ok'
    expect((await tailoring.waitForTailored('broken', { force: true })).verified).toBe(true) // Regenerate
  })

  it('a generated resume that fails the factual check is stored for review but never used', async () => {
    job('invented')
    fake.mode = 'invent'
    await expect(tailoring.waitForTailored('invented')).rejects.toThrow(/factual check.*Kubernetes/)
    fake.mode = 'ok'
    const stored = db.resumes.list({ jobId: 'invented' })[0]
    expect(stored.verified).toBe(false)
    expect(db.jobs.get('invented')!.resumeId).toBeNull()
    expect(tailoring.tailoringStatus('invented').state).toBe('failed')
  })

  it('without an AI key nothing is started and the reason is shown', async () => {
    job('nokey')
    delete process.env.OPENAI_API_KEY
    const status = tailoring.ensureTailored('nokey')
    process.env.OPENAI_API_KEY = 'test-key'
    expect(status.state).toBe('unavailable')
    expect(status.error).toMatch(/OPENAI_API_KEY/)
  })
})

describe('Open form & autofill', () => {
  it('uploads the tailored resume, leaves questions and Submit to you', async () => {
    job('form')
    const app = application('form')
    const resume = await tailoring.resumeForAutofill('form', false)
    const f = form()
    const result = await autofillApplication(app, resume, f.open)
    expect(result.resumeKind).toBe('tailored')
    expect(f.calls.filledWith!.resumeFiles[0]).toBe(db.resumes.get(resume.resumeId!)!.files.pdf)
    expect(resumeFileName(f.calls.filledWith!.resumeFiles[0])).toBe('Deependra Rajput.pdf')
    expect(result.questions).toEqual(['Why do you want to join HighLevel?'])
    expect(f.calls.submitted).toBe(0)
    expect(db.applications.get(app.id)!.resumeId).toBe(resume.resumeId)
  })

  it('downloads use "Deependra Rajput" for both formats, while files stay separate per job', () => {
    const a = db.resumes.get(db.jobs.get('form')!.resumeId!)!
    const b = db.resumes.get(db.jobs.get('busy')!.resumeId!)!
    expect([resumeFileName(a.files.pdf!), resumeFileName(a.files.docx)]).toEqual(['Deependra Rajput.pdf', 'Deependra Rajput.docx'])
    expect(a.files.pdf).not.toBe(b.files.pdf)
  })
})

describe('automatic application rules are unchanged', () => {
  it('a better tailored score does not make a low initial score eligible', async () => {
    const rec = await aa.checkJob('form')
    expect(rec.status).toBe('skipped')
    expect(rec.reason).toMatch(/Initial ATS match 20% \(needs at least 40%\)/)
  })

  it('a job for manual review is never submitted automatically, even with a tailored resume', async () => {
    job('linkedin', { url: 'https://in.linkedin.com/jobs/view/123' }, [{ term: 'React', importance: 'required', inResume: true }, ...['Node.js', 'TypeScript'].map((term) => ({ term, importance: 'preferred' as const, inResume: true })), ...Array.from({ length: 6 }, (_, i) => ({ term: `TypeScript${i}`, importance: 'preferred' as const, inResume: false }))])
    await tailoring.waitForTailored('linkedin')
    const rec = await aa.checkJob('linkedin')
    expect(rec.status).toBe('manual_review')
    const opened = { n: 0 }
    expect(await aa.processAutoApply('linkedin', { live: true, open: async () => { opened.n++; throw new Error('should not open') } })).toBeNull()
    expect(opened.n).toBe(0)
  })
})

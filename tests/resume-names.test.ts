import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Email } from '../src/types.ts'

const dir = mkdtempSync(join(tmpdir(), 'job-finder-names-'))
process.env.JOB_FINDER_DATA_DIR = dir

const db = await import('../src/db.ts')
const { loadResume, resumeFileName, saveResume } = await import('../src/finder.ts')
const { emailAttachment } = await import('../src/outreach.ts')

afterAll(() => {
  db.closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

/** Internal names as the app stores them: name, company and a unique id. */
const stored = (company: string, id: string, ext: string, body: string): string => {
  const file = join(dir, `DEEPENDRA_RAJPUT_${company}_${id}${ext}`)
  writeFileSync(file, body)
  return file
}

const email = (applicationId: string): Email => ({
  id: `e-${applicationId}`, applicationId, contactId: 'c', kind: 'outreach', followupNumber: 0, subject: '', body: '', status: 'draft',
  createdAt: 0, sentAt: null, messageId: null, inReplyTo: null, error: null, attachResumeId: null
})

beforeAll(() => {
  const s = db.getSettings()
  db.saveSettings({ ...s, applicant: { ...s.applicant, firstName: 'Deependra', lastName: 'Rajput' } })
})

describe('resume filenames seen outside the app', () => {
  it('are always "Deependra Rajput" with the right extension', () => {
    expect(resumeFileName('/data/resumes/DEEPENDRA_RAJPUT_Sarvam_AI_eb0aac30.pdf')).toBe('Deependra Rajput.pdf')
    expect(resumeFileName('/data/resumes/DEEPENDRA_RAJPUT_Sarvam_AI_eb0aac30.docx')).toBe('Deependra Rajput.docx')
    expect(resumeFileName('/x/Resume_Final_v3 (2).DOCX')).toBe('Deependra Rajput.docx')
  })

  it('never contain a company, job title, id, timestamp or score', () => {
    const name = resumeFileName('/r/DEEPENDRA_RAJPUT_Senior_Full_Stack_Acme_1731830400000_91_3f2a9c1b.pdf')
    expect(name).toBe('Deependra Rajput.pdf')
    expect(name).not.toMatch(/acme|senior|\d/i)
  })

  it('fall back to the name on your resume when Application details are empty', () => {
    const s = db.getSettings()
    db.saveSettings({ ...s, applicant: { ...s.applicant, firstName: '', lastName: '' } })
    saveResume('cv.pdf', 'Deependra Rajput\nFull stack developer with 3 years of experience building React apps.', null, undefined, Buffer.from(`%PDF-1.4 ${'x'.repeat(300)}`))
    expect(resumeFileName('/a/b.pdf')).toBe('Deependra Rajput.pdf')
    db.saveSettings({ ...db.getSettings(), applicant: { ...db.getSettings().applicant, firstName: 'Deependra', lastName: 'Rajput' } })
  })
})

describe('tailored resumes stay separate', () => {
  it('two jobs keep two stored files; both go out as "Deependra Rajput.pdf"', () => {
    const a = stored('Sarvam_AI', 'aaaa1111', '.pdf', '%PDF-1.4 tailored for Sarvam')
    const b = stored('Acme', 'bbbb2222', '.pdf', '%PDF-1.4 tailored for Acme')
    for (const [id, file] of [['sarvam', a], ['acme', b]] as const) {
      db.resumes.put({ id: `r-${id}`, jobId: `j-${id}`, createdAt: 0, resume: {} as never, atsBefore: 0, atsAfter: 0, changes: [], warnings: [], files: { docx: `${file}.missing.docx`, pdf: file } })
      db.applications.put({ id: `app-${id}`, jobId: `j-${id}`, resumeId: `r-${id}`, status: 'approved', createdAt: 0, appliedAt: null, updatedAt: 0, notes: '' })
    }
    const first = emailAttachment(email('app-sarvam'))!
    const second = emailAttachment(email('app-acme'))!
    expect([first.filename, second.filename]).toEqual(['Deependra Rajput.pdf', 'Deependra Rajput.pdf'])
    expect(first.path).not.toBe(second.path)
    expect(readFileSync(first.path, 'utf8')).toMatch(/Sarvam/)
    expect(readFileSync(second.path, 'utf8')).toMatch(/Acme/)
  })

  it('the original resume is attached under your name but never renamed on disk', () => {
    saveResume('My Old CV (final).docx', 'Deependra Rajput\nFull stack developer with 3 years of experience building React apps.', null, undefined, Buffer.from('PK original docx bytes'))
    const original = loadResume()!
    const att = emailAttachment(email('no-such-application'))!
    expect(att.filename).toBe('Deependra Rajput.docx')
    expect(att.path).toBe(original.file)
    expect(existsSync(original.file!)).toBe(true)
    expect(original.fileName).toBe('My Old CV (final).docx')
    expect(readFileSync(original.file!, 'utf8')).toBe('PK original docx bytes')
  })
})

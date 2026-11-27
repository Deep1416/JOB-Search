import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { MasterResume, ScoredJob } from '../src/types.ts'

// Isolated database for this file.
const dir = mkdtempSync(join(tmpdir(), 'job-finder-test-'))
process.env.JOB_FINDER_DATA_DIR = dir
delete process.env.ANTHROPIC_API_KEY

const db = await import('../src/db.ts')
const { applyProposal } = await import('../src/tailor.ts')
const { atsScore, hasEvidence, termInText } = await import('../src/ats.ts')
const { emailsInDescription } = await import('../src/contacts.ts')
const { fieldFor, applicationUrl } = await import('../src/apply.ts')
const { classifyHeuristic, scheduleFollowups, draftOutreach, emailAttachment } = await import('../src/outreach.ts')
const { bodyText } = await import('../src/mailer.ts')
const { discoverCompanies, loadCompanies, saveResume } = await import('../src/finder.ts')

afterAll(() => {
  db.closeDatabase()
  rmSync(dir, { recursive: true, force: true })
})

const master: MasterResume = {
  contact: { name: 'Asha Rao', email: 'asha@example.com', phone: '+91 90000 00000', location: 'Pune, India', links: ['linkedin.com/in/asha'] },
  headline: 'Full Stack Developer',
  summary: 'Full stack developer with 3 years building React and Node.js apps.',
  skills: [
    { category: 'Frontend', items: ['React', 'Tailwind CSS'] },
    { category: 'Backend', items: ['Node.js', 'Express', 'PostgreSQL', 'Redis'] }
  ],
  experience: [
    { company: 'Acme', title: 'SDE I', location: 'Pune', start: 'Apr 2024', end: 'Present', bullets: ['Built RESTful services in Node.js handling 3,000+ daily calls.', 'Cut latency by 40% with Redis caching.'] },
    { company: 'Beta', title: 'Associate Engineer', location: 'Remote', start: 'Jan 2023', end: 'Mar 2024', bullets: ['Built React dashboards used by 500+ learners.'] }
  ],
  projects: [{ name: 'Shop', tech: 'Next.js, Stripe', bullets: ['Built checkout with Stripe webhooks.'] }],
  education: [{ degree: 'B.Tech', institution: 'ITM', dates: '2019-2023', details: '' }],
  achievements: []
}

const proposal = {
  headline: 'Backend Engineer — Node.js, PostgreSQL',
  summary: 'Backend-focused engineer with 3 years of Node.js and PostgreSQL experience.',
  skills: [{ category: 'Core', items: ['Node.js', 'REST APIs', 'PostgreSQL', 'Kubernetes', 'Redis'] }],
  experience: [
    { index: 0, bullets: ['Designed REST APIs in Node.js serving 3,000+ daily calls.', 'Reduced latency 40% using Redis caching.'] },
    { index: 1, bullets: ['Built React dashboards for 5,000 learners using GraphQL.'] }
  ],
  projects: [{ index: 0, bullets: ['Implemented Stripe webhook checkout.'] }],
  addedKeywords: [
    { term: 'REST APIs', evidence: 'Built RESTful services in Node.js' },
    { term: 'Kubernetes', evidence: 'deployed on Kubernetes clusters' }
  ],
  changes: ['Reordered skills']
}

describe('tailoring safety checks', () => {
  const { resume, warnings } = applyProposal(master, proposal)

  it('keeps honest rewrites', () => {
    expect(resume.headline).toBe(proposal.headline)
    expect(resume.experience[0].bullets).toEqual(proposal.experience[0].bullets)
    expect(resume.skills[0].items).toEqual(['Node.js', 'REST APIs', 'PostgreSQL', 'Redis'])
  })

  it('drops skills without proof and reverts bullets with invented facts', () => {
    expect(resume.skills.flatMap((s) => s.items)).not.toContain('Kubernetes')
    expect(resume.experience[1].bullets).toEqual(master.experience[1].bullets)
    expect(warnings.join('\n')).toMatch(/Kubernetes/)
    expect(warnings.join('\n')).toMatch(/Associate Engineer at Beta/)
  })

  it('never changes employers, titles, dates, education or contact details', () => {
    expect(resume.experience.map((e) => [e.company, e.title, e.start, e.end])).toEqual(master.experience.map((e) => [e.company, e.title, e.start, e.end]))
    expect(resume.education).toEqual(master.education)
    expect(resume.contact).toEqual(master.contact)
  })

  it('reverts a summary that adds a skill', () => {
    const r = applyProposal(master, { ...proposal, summary: 'Engineer skilled in Node.js and Kubernetes.' })
    expect(r.resume.summary).toBe(master.summary)
  })
})

describe('ATS scoring', () => {
  it('matches aliases and weights required keywords', () => {
    expect(termInText('Node.js', 'Built NodeJS services')).toBe(true)
    expect(termInText('Microservices', 'micro-services architecture')).toBe(true)
    expect(termInText('Kafka', 'Built REST APIs')).toBe(false)
    const keywords = [
      { term: 'React', importance: 'required' as const, inResume: true },
      { term: 'Kafka', importance: 'preferred' as const, inResume: false }
    ]
    expect(atsScore(keywords, 'React developer')).toBe(67)
    expect(hasEvidence('built  restful services', 'Built RESTful services in Node.js')).toBe(true)
    expect(hasEvidence('deployed on Kubernetes', 'Built RESTful services')).toBe(false)
  })
})

describe('contacts and forms', () => {
  it('extracts recruiting emails from postings and skips non-recruiting ones', () => {
    const job = { description: 'Send your CV to talent@acme.com. Privacy questions: privacy@acme.com. Questions? hiring.team@acme.io.' } as ScoredJob
    expect(emailsInDescription(job)).toEqual([
      { email: 'talent@acme.com', title: 'Recruiting' },
      { email: 'hiring.team@acme.io', title: 'Recruiting' }
    ])
  })

  it('maps form labels to applicant fields', () => {
    expect(fieldFor('First Name *')).toBe('firstName')
    expect(fieldFor('Email address')).toBe('email')
    expect(fieldFor('LinkedIn Profile')).toBe('linkedin')
    expect(fieldFor('Expected CTC (LPA)')).toBe('expectedCtc')
    expect(fieldFor('Full name')).toBe('fullName')
    expect(fieldFor('Why do you want to join us?')).toBeNull()
    expect(applicationUrl({ url: 'https://jobs.lever.co/cred/abc' } as ScoredJob)).toBe('https://jobs.lever.co/cred/abc/apply')
    expect(applicationUrl({ url: 'https://jobs.ashbyhq.com/atlan/xyz' } as ScoredJob)).toBe('https://jobs.ashbyhq.com/atlan/xyz/application')
  })
})

describe('replies', () => {
  it('classifies common recruiter replies', () => {
    expect(classifyHeuristic('Re: Application', 'Could you share your availability for an interview next week?')).toBe('interview')
    expect(classifyHeuristic('Update', 'Unfortunately we have decided to move forward with other candidates.')).toBe('rejection')
    expect(classifyHeuristic('Automatic reply', 'I am out of office until Monday.')).toBe('auto_reply')
  })

  it('extracts the reply text without quoted history', () => {
    const raw = 'From: a@b.com\r\nSubject: Re: hi\r\n\r\nThanks, let us talk Tuesday.\r\nOn Mon, X wrote:\r\n> old message'
    expect(bodyText(raw)).toBe('Thanks, let us talk Tuesday.')
  })
})

describe('follow-ups', () => {
  const DAY = 86_400_000
  let appId = ''
  let sentAt = 0

  beforeAll(async () => {
    const job = { id: 'job-1', title: 'Backend Engineer', company: 'Acme', description: '', matchedSkills: ['Node.js'], score: 80 } as unknown as ScoredJob
    db.jobs.put({ id: 'job-1', job, status: 'shortlisted', foundAt: Date.now(), analysis: null, resumeId: null })
    const app = db.applications.put({ id: db.newId(), jobId: 'job-1', resumeId: null, status: 'applied', createdAt: Date.now(), appliedAt: Date.now(), updatedAt: Date.now(), notes: '' })
    appId = app.id
    const contact = db.contacts.put({ id: db.newId(), jobId: 'job-1', company: 'Acme', name: 'Priya Shah', email: 'priya@acme.com', title: 'Recruiter', source: 'manual', confidence: null, createdAt: Date.now() })
    const email = await draftOutreach(app, contact, null)
    expect(email.status).toBe('draft')
    expect(email.body).toMatch(/^Hi Priya,/)
    sentAt = Date.now() - 6 * DAY
    db.emails.put({ ...email, status: 'sent', sentAt, messageId: '<m1@test>' })
  })

  it('drafts the first follow-up when due, threaded under the outreach email, and only once', () => {
    expect(scheduleFollowups(sentAt + 4 * DAY)).toBe(0)
    expect(scheduleFollowups(sentAt + 5 * DAY + 1)).toBe(1)
    expect(scheduleFollowups(sentAt + 5 * DAY + 2)).toBe(0)
    const followup = db.emails.list({ jobId: appId }).find((e) => e.kind === 'followup')
    expect(followup?.status).toBe('draft')
    expect(followup?.inReplyTo).toBe('<m1@test>')
  })

  it('stops following up once the recruiter replies', () => {
    db.replies.put({ id: db.newId(), applicationId: appId, emailId: null, from: 'priya@acme.com', subject: 'Re', snippet: 'Thanks', receivedAt: Date.now(), category: 'positive' })
    expect(scheduleFollowups(sentAt + 30 * DAY)).toBe(0)
  })
})

describe('career page discovery', () => {
  it('finds careers pages linked from board listings that are not watched yet', () => {
    const job = (company: string, url: string, links: string[] = []) => ({ company, url, links }) as never
    const found = discoverCompanies([
      job('Acme Labs', 'https://www.linkedin.com/jobs/view/1', ['https://jobs.lever.co/acmelabs/xyz', 'https://jobs.lever.co/acmelabs/other']),
      job('GitLab', 'https://job-boards.greenhouse.io/gitlab/jobs/1'),
      job('Nimbus', 'https://apply.workable.com/nimbus/j/ABC/')
    ])
    expect(found).toEqual([
      { ats: 'lever', slug: 'acmelabs', name: 'Acme Labs' },
      { ats: 'workable', slug: 'nimbus', name: 'Nimbus' }
    ])
    expect(loadCompanies().length).toBeGreaterThan(60)
  })
})

describe('email attachments', () => {
  const base = { id: 'e', applicationId: 'app-x', contactId: 'c', followupNumber: 0, subject: '', body: '', status: 'draft' as const, createdAt: 0, sentAt: null, messageId: null, inReplyTo: null, error: null, attachResumeId: null }

  it('attaches nothing when there is no resume file', () => {
    expect(emailAttachment({ ...base, kind: 'outreach' })).toBeNull()
  })

  it('attaches the uploaded resume to outreach, never to follow-ups', () => {
    db.saveSettings({ ...db.getSettings(), applicant: { ...db.getSettings().applicant, firstName: 'Asha', lastName: 'Rao' } })
    saveResume('Asha_Rao_Resume.pdf', 'resume text', null, undefined, Buffer.from('%PDF-1.4 test'))
    expect(emailAttachment({ ...base, kind: 'outreach' })?.filename).toBe('Asha Rao.pdf')
    expect(emailAttachment({ ...base, kind: 'followup', followupNumber: 1 })).toBeNull()
  })

  it('prefers the tailored resume for the application', () => {
    const docx = join(dir, 'Asha_Rao_Acme_1a2b3c4d.docx')
    writeFileSync(docx, 'docx')
    db.resumes.put({ id: 'r-x', jobId: 'job-x', createdAt: 0, resume: {} as never, atsBefore: 0, atsAfter: 0, changes: [], warnings: [], files: { docx, pdf: null } })
    db.applications.put({ id: 'app-x', jobId: 'job-x', resumeId: 'r-x', status: 'approved', createdAt: 0, appliedAt: null, updatedAt: 0, notes: '' })
    expect(emailAttachment({ ...base, kind: 'outreach' })).toEqual({ filename: 'Asha Rao.docx', path: docx })
  })
})


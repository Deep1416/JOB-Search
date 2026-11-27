import { describe, expect, it } from 'vitest'
import { dedupe, filterAndScore, matchesLocation, remoteOpenToIndia, titleRoles } from '../src/match.ts'
import { buildProfile, contactFromText, yearsOfExperience } from '../src/resume.ts'
import { findSkills } from '../src/skills.ts'
import { htmlToText, toEpochMs } from '../src/sources/http.ts'
import { detectBoard } from '../src/sources/careers.ts'
import type { Profile, RawJob, SearchOptions } from '../src/types.ts'

const NOW = Date.parse('2026-11-04T12:00:00Z')

function job(over: Partial<RawJob> = {}): RawJob {
  return {
    id: 'j1',
    title: 'Software Engineer',
    company: 'Acme',
    location: 'Bengaluru, India',
    remote: false,
    url: 'https://example.com/j1',
    postedAt: NOW - 3 * 3_600_000,
    description: 'We use React, Node.js, TypeScript and PostgreSQL on AWS.',
    source: 'Acme careers (Greenhouse)',
    kind: 'career-page',
    ...over
  }
}

const profile: Profile = {
  name: 'Test',
  skills: ['React', 'Node.js', 'TypeScript', 'PostgreSQL'],
  yearsExperience: 3,
  suggestedRoles: ['sde', 'fullstack', 'frontend', 'backend']
}

const opts: SearchOptions = { roles: ['sde', 'frontend', 'backend', 'fullstack'], location: 'india+remote', hours: 24, includeSenior: false, useAi: false }

describe('titleRoles', () => {
  it('classifies engineering titles', () => {
    expect(titleRoles('Senior Frontend Engineer')).toEqual(['frontend'])
    expect(titleRoles('Backend Developer (Node.js)')).toEqual(['backend'])
    expect(titleRoles('Full-Stack Developer')).toEqual(['fullstack'])
    expect(titleRoles('SDE II')).toEqual(['sde'])
    expect(titleRoles('Software Development Engineer')).toEqual(['sde'])
    expect(titleRoles('React Developer')).toEqual(['frontend'])
  })

  it('ignores other disciplines and mobile, QA, management and devrel', () => {
    for (const t of ['Engineering Manager', 'Product Designer', 'Android Engineer', 'QA Engineer', 'Data Engineer', 'Software Engineering Intern', 'Developer Relations Engineer', 'Sales Engineer']) {
      expect(titleRoles(t), t).toEqual([])
    }
  })
})

describe('location', () => {
  it('accepts remote jobs open to India and rejects country-restricted ones', () => {
    expect(remoteOpenToIndia('Worldwide')).toBe(true)
    expect(remoteOpenToIndia('APAC')).toBe(true)
    expect(remoteOpenToIndia('Remote')).toBe(true)
    expect(remoteOpenToIndia('')).toBe(true)
    expect(remoteOpenToIndia('Remote - India')).toBe(true)
    expect(remoteOpenToIndia('United States')).toBe(false)
    expect(remoteOpenToIndia('Remote, Poland')).toBe(false)
  })

  it('applies the location mode', () => {
    const remoteUs = job({ location: 'USA', remote: true })
    const pune = job({ location: 'Pune' })
    expect(matchesLocation(pune, 'india+remote')).toBe(true)
    expect(matchesLocation(remoteUs, 'india+remote')).toBe(false)
    expect(matchesLocation(remoteUs, 'anywhere')).toBe(true)
    expect(matchesLocation(job({ location: 'Worldwide', remote: true }), 'india')).toBe(false)
  })
})

describe('filterAndScore', () => {
  it('keeps fresh matching jobs and scores skill overlap', () => {
    const jobs = [
      job(),
      job({ id: 'old', title: 'Frontend Engineer', postedAt: NOW - 30 * 3_600_000 }),
      job({ id: 'pm', title: 'Product Manager' }),
      job({ id: 'staff', title: 'Staff Software Engineer' }),
      job({ id: 'java', title: 'Backend Engineer', description: 'Java, Spring Boot, Kafka, Oracle' })
    ]
    const result = filterAndScore(jobs, profile, opts, () => false, NOW)
    expect(result.map((j) => j.id)).toEqual(['j1', 'java'])
    expect(result[0].matchedSkills).toEqual(['TypeScript', 'React', 'Node.js', 'PostgreSQL', 'AWS'].filter((s) => profile.skills.includes(s)))
    expect(result[0].missingSkills).toContain('AWS')
    expect(result[0].score).toBeGreaterThan(result[1].score)
    expect(filterAndScore(jobs, profile, { ...opts, includeSenior: true }, () => false, NOW).find((j) => j.id === 'staff')?.seniority).toBe('stretch')
  })

  it('prefers the career-page copy of a job listed twice', () => {
    const board = job({ id: 'b', kind: 'job-board', source: 'Remotive', company: 'Acme Inc.' })
    expect(dedupe([board, job()]).map((j) => j.id)).toEqual(['j1'])
  })
})

describe('resume profile', () => {
  const text = `DEEPENDRA RAJPUT
Full Stack Developer | React.js • Node.js • TypeScript
Full Stack Developer with 3+ years of experience building React/Next.js interfaces and Node.js/Express services with PostgreSQL and Redis on AWS.
Software Development Engineer I  Synthlane | Apr 2025 – Present
Associate Software Engineer | Apr 2024 – Apr 2025
B.Tech, Civil Engineering | 2019–2023`

  it('extracts name, skills, experience and roles', () => {
    const p = buildProfile(text)
    expect(p.name).toBe('Deependra Rajput')
    expect(p.yearsExperience).toBe(3)
    expect(p.skills).toEqual(expect.arrayContaining(['React', 'Next.js', 'Node.js', 'Express', 'TypeScript', 'PostgreSQL', 'Redis', 'AWS']))
    expect(p.suggestedRoles).toEqual(['sde', 'fullstack', 'frontend', 'backend'])
  })

  it('reads contact details from the resume header', () => {
    const header = 'ASHA RAO\nFull Stack Developer\nPune, Maharashtra, India  |  +91 9876543210  |  asha.rao@gmail.com\nlinkedin.com/in/asharao  |  github.com/asha-r\nSUMMARY\nBuilt 3,000+ APIs in 2024.'
    expect(contactFromText(header)).toEqual({
      name: 'Asha Rao',
      email: 'asha.rao@gmail.com',
      phone: '+91 9876543210',
      location: 'Pune, Maharashtra, India',
      linkedin: 'https://linkedin.com/in/asharao',
      github: 'https://github.com/asha-r'
    })
    expect(contactFromText('No contact details here at all, just text.').location).toBe('')
  })

  it('falls back to dated job entries, ignoring year-only education ranges', () => {
    expect(yearsOfExperience('Engineer | Jul 2023 – Present\nB.Tech 2015–2019', new Date('2026-07-01'))).toBe(3)
    expect(yearsOfExperience('No dates here')).toBeNull()
  })
})

describe('helpers', () => {
  it('matches skills without false positives', () => {
    expect(findSkills('Java and JavaScript, Node.js, C++, golang')).toEqual(['JavaScript', 'Java', 'Go', 'C++', 'Node.js'])
    expect(findSkills('for the rest of the team, ship containers of goods')).toEqual([])
  })

  it('decodes entity-encoded HTML and parses dates', () => {
    expect(htmlToText('&lt;p&gt;Hello &amp;amp; welcome&lt;/p&gt;')).toBe('Hello & welcome')
    expect(toEpochMs('2026-11-04T03:37:22+00:00')).toBe(Date.parse('2026-11-04T03:37:22Z'))
    expect(toEpochMs('2026-10-29T18:22:41')).toBe(Date.parse('2026-10-29T18:22:41Z'))
    expect(toEpochMs(1793692812)).toBe(1793692812000)
    expect(toEpochMs(1790573982021)).toBe(1790573982021)
    expect(toEpochMs('2026-11-04 09:30:00 UTC')).toBe(Date.parse('2026-11-04T09:30:00Z'))
    expect(toEpochMs('2026-05-29')).toBe(Date.parse('2026-05-29T00:00:00Z'))
  })

  it('recognises careers-page links on supported systems', () => {
    expect(detectBoard('https://job-boards.greenhouse.io/gitlab/jobs/123')).toEqual({ ats: 'greenhouse', slug: 'gitlab' })
    expect(detectBoard('https://boards.greenhouse.io/embed/job_app?for=stripe&token=1')).toEqual({ ats: 'greenhouse', slug: 'stripe' })
    expect(detectBoard('https://jobs.lever.co/cred/abc-123/apply')).toEqual({ ats: 'lever', slug: 'cred' })
    expect(detectBoard('https://jobs.ashbyhq.com/atlan/uuid')).toEqual({ ats: 'ashby', slug: 'atlan' })
    expect(detectBoard('https://jobs.smartrecruiters.com/Swiggy/7440001-sde')).toEqual({ ats: 'smartrecruiters', slug: 'Swiggy' })
    expect(detectBoard('https://apply.workable.com/huggingface/j/81B46579FE/')).toEqual({ ats: 'workable', slug: 'huggingface' })
    expect(detectBoard('https://bunq.recruitee.com/o/backend-engineer')).toEqual({ ats: 'recruitee', slug: 'bunq' })
    expect(detectBoard('https://apply.workable.com/j/81B46579FE')).toBeNull()
    expect(detectBoard('https://www.linkedin.com/jobs/view/123')).toBeNull()
    expect(detectBoard('not a url')).toBeNull()
  })
})

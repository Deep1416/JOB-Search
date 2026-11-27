import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { DATA_DIR, getSettings, kvGet, kvSet, logEvent, ROOT, saveSettings } from './db.ts'
import { buildProfile, contactFromText } from './resume.ts'
import { BOARDS } from './sources/boards.ts'
import { detectBoard, fetchCareerPage, type Company } from './sources/careers.ts'
import { mapLimit } from './sources/http.ts'
import type { MasterResume, Profile, RawJob, SearchOptions, SearchResult, SourceReport } from './types.ts'

export { DATA_DIR }

export interface StoredResume {
  fileName: string
  text: string
  profile: Profile
  uploadedAt: number
  /** Structured copy used for tailoring (needs AI). */
  master: MasterResume | null
  masterError?: string
  /** The uploaded file, attached to applications that have no tailored resume. */
  file?: string
}

export function loadResume(): StoredResume | null {
  const stored = kvGet<StoredResume | null>('resume', null)
  if (stored) return stored
  // Resume uploaded before the database existed.
  try {
    const legacy = JSON.parse(readFileSync(join(DATA_DIR, 'resume.json'), 'utf8')) as StoredResume
    const migrated = { ...legacy, master: null }
    kvSet('resume', migrated)
    return migrated
  } catch {
    return null
  }
}

/**
 * The name every resume goes out under (download, employer upload, email
 * attachment): your name plus the file type, e.g. "Deependra Rajput.pdf".
 * Stored files keep their own unique paths, so versions never overwrite each other.
 */
export function resumeFileName(file: string): string {
  const a = getSettings().applicant
  const name = (`${a.firstName} ${a.lastName}`.trim() || loadResume()?.profile.name || 'Resume').replace(/[^\p{L}\p{N} .'-]+/gu, ' ').replace(/\s+/g, ' ').trim()
  return `${name || 'Resume'}${extname(file).toLowerCase()}`
}

export function saveResume(fileName: string, text: string, master: MasterResume | null = null, masterError?: string, data?: Buffer): StoredResume {
  let file: string | undefined
  if (data) {
    const dir = join(DATA_DIR, 'original-resume')
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(dir, { recursive: true })
    file = join(dir, basename(fileName).replace(/[^\w.() -]+/g, '_'))
    writeFileSync(file, data)
  }
  const stored: StoredResume = {
    fileName,
    text,
    profile: buildProfile(text),
    uploadedAt: Date.now(),
    master,
    ...(masterError ? { masterError } : {}),
    ...(file ? { file } : {})
  }
  kvSet('resume', stored)
  return stored
}

/**
 * Fills empty application details (name, email, phone, links, location)
 * from the resume. Fields you already filled in are never changed.
 */
export function prefillApplicant(stored: StoredResume): string[] {
  const m = stored.master
  const found = contactFromText(stored.text)
  const fullName = m?.contact.name || found.name || stored.profile.name || ''
  const [firstName = '', ...rest] = fullName.split(/\s+/)
  const link = (re: RegExp, fallback: string): string => m?.contact.links.find((l) => re.test(l)) ?? fallback
  const candidates: Partial<Record<keyof ReturnType<typeof getSettings>['applicant'], string>> = {
    firstName,
    lastName: rest.join(' '),
    email: m?.contact.email || found.email,
    phone: m?.contact.phone || found.phone,
    location: m?.contact.location || found.location,
    linkedin: link(/linkedin/i, found.linkedin),
    github: link(/github/i, found.github),
    currentCompany: m?.experience[0]?.company ?? ''
  }
  const s = getSettings()
  const filled: string[] = []
  const applicant = { ...s.applicant }
  for (const [key, value] of Object.entries(candidates) as [keyof typeof applicant, string][]) {
    if (!applicant[key] && value) {
      applicant[key] = value
      filled.push(key)
    }
  }
  const fromName = s.email.fromName || fullName
  if (filled.length || fromName !== s.email.fromName) saveSettings({ ...s, applicant, email: { ...s.email, fromName } })
  if (filled.length) logEvent('settings', `Filled application details from your resume: ${filled.join(', ')}`)
  return filled
}

export interface WatchedCompany extends Company {
  /** Found automatically from a job link, or added by you. */
  origin: 'built-in' | 'discovered' | 'added'
}

const companyKey = (c: Pick<Company, 'ats' | 'slug'>): string => `${c.ats}:${c.slug.toLowerCase()}`
/** A discovered or added careers page is dropped after this many failed searches in a row. */
const MAX_FAILURES = 3

/** Built-in companies plus the ones discovered from job links or added by you. */
export function loadCompanies(): WatchedCompany[] {
  const builtIn = (JSON.parse(readFileSync(join(ROOT, 'companies.json'), 'utf8')) as Company[]).map((c) => ({ ...c, origin: 'built-in' as const }))
  const extra = kvGet<WatchedCompany[]>('extraCompanies', [])
  const seen = new Set(builtIn.map(companyKey))
  return [...builtIn, ...extra.filter((c) => !seen.has(companyKey(c)))]
}

/** Checks a careers page works, then watches it in every future search. */
export async function addCompany(c: Company, origin: 'discovered' | 'added'): Promise<{ company: WatchedCompany; jobs: RawJob[] }> {
  const known = loadCompanies().find((k) => companyKey(k) === companyKey(c))
  if (known) return { company: known, jobs: [] }
  const jobs = await fetchCareerPage(c)
  const company = { ...c, origin }
  kvSet('extraCompanies', [...kvGet<WatchedCompany[]>('extraCompanies', []), company])
  return { company, jobs }
}

function recordResult(c: WatchedCompany, ok: boolean): void {
  if (c.origin === 'built-in') return
  const failures = kvGet<Record<string, number>>('companyFailures', {})
  const key = companyKey(c)
  failures[key] = ok ? 0 : (failures[key] ?? 0) + 1
  kvSet('companyFailures', failures)
  if (failures[key] >= MAX_FAILURES) kvSet('extraCompanies', kvGet<WatchedCompany[]>('extraCompanies', []).filter((x) => companyKey(x) !== key))
}

/** Careers pages linked from job-board listings that are not watched yet. */
export function discoverCompanies(jobs: RawJob[]): Company[] {
  const known = new Set(loadCompanies().map(companyKey))
  const found = new Map<string, Company>()
  for (const job of jobs) {
    for (const link of [job.url, ...(job.links ?? [])]) {
      const board = detectBoard(link)
      if (!board) continue
      const key = companyKey(board)
      if (!known.has(key) && !found.has(key)) found.set(key, { ...board, name: job.company || board.slug })
    }
  }
  return [...found.values()]
}

/** Fetches listings from every career page and board; a failing source never fails the search. */
export async function collect(opts: SearchOptions): Promise<{ jobs: RawJob[]; sources: SourceReport[] }> {
  const sources: SourceReport[] = []
  const careerPages = mapLimit(loadCompanies(), 8, async (c) => {
    try {
      const jobs = await fetchCareerPage(c)
      sources.push({ source: `${c.name} careers`, fetched: jobs.length })
      recordResult(c, true)
      return jobs
    } catch (err) {
      sources.push({ source: `${c.name} careers`, fetched: 0, error: (err as Error).message })
      recordResult(c, false)
      return []
    }
  })
  const boards = Promise.all(
    BOARDS.map(async (b) => {
      const missing = b.missingConfig?.()
      if (missing) {
        sources.push({ source: b.name, fetched: 0, error: missing })
        return []
      }
      try {
        const jobs = await b.fetch(opts.roles, opts.hours)
        sources.push({ source: b.name, fetched: jobs.length })
        return jobs
      } catch (err) {
        sources.push({ source: b.name, fetched: 0, error: (err as Error).message })
        return []
      }
    })
  )
  const [a, b] = await Promise.all([careerPages, boards])

  // New careers pages linked from board listings are checked now and watched from then on.
  const discovered = await mapLimit(discoverCompanies(b.flat()).slice(0, 25), 6, async (c) => {
    try {
      const { jobs } = await addCompany(c, 'discovered')
      sources.push({ source: `${c.name} careers (newly found)`, fetched: jobs.length })
      logEvent('companies', `Now watching ${c.name}'s careers page`)
      return jobs
    } catch {
      return []
    }
  })
  return { jobs: [...a.flat(), ...b.flat(), ...discovered.flat()], sources: sources.sort((x, y) => x.source.localeCompare(y.source)) }
}

export function toCsv(result: SearchResult): string {
  const cell = (v: unknown): string => `"${String(v ?? '').replace(/"/g, '""')}"`
  const rows = result.jobs.map((j) =>
    [j.score, j.ai?.verdict ?? '', j.title, j.company, j.location, j.remote ? 'yes' : '', Math.round(j.ageHours), j.source, j.matchedSkills.join('; '), j.ai?.reason ?? '', j.url]
      .map(cell)
      .join(',')
  )
  return ['Score,Verdict,Title,Company,Location,Remote,Posted (hours ago),Source,Matched skills,Why,Apply link', ...rows].join('\n')
}

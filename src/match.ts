import { findSkills } from './skills.ts'
import type { LocationMode, Profile, RawJob, Role, ScoredJob, SearchOptions } from './types.ts'

const ROLE_PATTERNS: Record<Role, RegExp> = {
  fullstack: /full[\s-]?stack|\bmern\b|\bmean stack\b/i,
  frontend: /front[\s-]?end|\bui (?:engineer|developer)\b|\b(?:react(?:\.?js)?|angular|vue(?:\.?js)?|javascript|web) (?:engineer|developer)\b/i,
  backend: /back[\s-]?end|server[\s-]side|\b(?:node(?:\.?js)?|api|python|java|golang|go|django|ruby|php) (?:engineer|developer)\b/i,
  sde: /\b(?:sde|swe)\b|software (?:development )?(?:engineer|developer)|member of (?:the )?technical staff|\bmts\b|\b(?:application|product|platform) (?:engineer|developer)\b|^(?:senior |sr\.? )?(?:engineer|developer)\b/i
}

/** Titles outside the four roles: management, other disciplines, mobile, QA, data, interns. */
const EXCLUDED_TITLE =
  /\b(?:manager|director|head of|vp|vice president|recruit\w*|sales|account|marketing|designer|analyst|scientist|support|success|consultant|writer|counsel|legal|finance|intern(?:ship)?|trainee|apprentice|ios|android|mobile|embedded|firmware|hardware|qa|quality|test(?:ing)?|sdet|security|sre|site reliability|devops|data engineer|machine learning|ml engineer|research(?:er)?|solutions? engineer|sales engineer|support engineer|relations|advocate|evangelist)\b/i

const TOO_SENIOR = /\b(?:staff|principal|distinguished|architect|lead|director|head)\b/i
const SENIOR = /\b(?:senior|sr\.?|iii|sde[\s-]?3|level 3)\b/i

export function titleRoles(title: string): Role[] {
  if (EXCLUDED_TITLE.test(title)) return []
  return (Object.keys(ROLE_PATTERNS) as Role[]).filter((r) => ROLE_PATTERNS[r].test(title))
}

const INDIA =
  /\bindia\b|bengaluru|bangalore|hyderabad|pune|mumbai|delhi|gurgaon|gurugram|noida|chennai|kolkata|ahmedabad|jaipur|indore|bhopal|gwalior|chandigarh|kochi|coimbatore|thiruvananthapuram|trivandrum/i
const OPEN_REMOTE = /worldwide|anywhere|global|\bapac\b|\basia\b|\bemea\b.*\bapac\b/i

/** Whether someone in India can take this remote job. */
export function remoteOpenToIndia(location: string): boolean {
  if (INDIA.test(location) || OPEN_REMOTE.test(location)) return true
  // "Remote", "Remote - " and the like, with no country restriction.
  return location.replace(/remote|work from home|wfh|[^a-z]/gi, '').length === 0
}

export function matchesLocation(job: RawJob, mode: LocationMode): boolean {
  const inIndia = INDIA.test(job.location)
  const remoteOk = job.remote && remoteOpenToIndia(job.location)
  switch (mode) {
    case 'india':
      return inIndia
    case 'remote':
      return remoteOk
    case 'india+remote':
      return inIndia || remoteOk
    case 'anywhere':
      return true
  }
}

/** Same title at the same company, e.g. one job listed on its career page and a board. */
function dedupeKey(job: RawJob): string {
  const norm = (s: string): string => s.toLowerCase().replace(/\b(inc|ltd|llc|pvt|private|limited|technologies|labs)\b|[^a-z0-9]/g, '')
  return `${norm(job.company)}|${norm(job.title)}`
}

export function dedupe(jobs: RawJob[]): RawJob[] {
  const byKey = new Map<string, RawJob>()
  for (const job of jobs) {
    const key = dedupeKey(job)
    const existing = byKey.get(key)
    if (!existing || (existing.kind === 'job-board' && job.kind === 'career-page')) byKey.set(key, job)
  }
  return [...byKey.values()]
}

/**
 * Keeps jobs for the selected roles, location and time window, and scores
 * each against the resume. Score (0-100): skill overlap 60%, resume skills
 * named in the title 15%, seniority fit 15%, freshness 10%.
 */
export function filterAndScore(jobs: RawJob[], profile: Profile, opts: SearchOptions, isNew: (id: string) => boolean, now = Date.now()): ScoredJob[] {
  const years = profile.yearsExperience ?? 0
  const resumeSkills = new Set(profile.skills)
  const scored: ScoredJob[] = []

  for (const job of dedupe(jobs)) {
    if (!job.url || !job.title) continue
    const ageHours = (now - job.postedAt) / 3_600_000
    if (!job.postedAt || ageHours > opts.hours || ageHours < -1) continue
    const roles = titleRoles(job.title).filter((r) => opts.roles.includes(r))
    if (roles.length === 0) continue
    if (!matchesLocation(job, opts.location)) continue
    if (TOO_SENIOR.test(job.title) && !opts.includeSenior && years < 7) continue

    const jobSkills = findSkills(`${job.title}\n${job.description}`)
    const matchedSkills = jobSkills.filter((s) => resumeSkills.has(s))
    const missingSkills = jobSkills.filter((s) => !resumeSkills.has(s))
    const skillScore = jobSkills.length ? matchedSkills.length / Math.min(jobSkills.length, 10) : 0.2
    const titleSkills = findSkills(job.title)
    const titleScore = titleSkills.length ? titleSkills.filter((s) => resumeSkills.has(s)).length / titleSkills.length : 0.5
    const seniority: ScoredJob['seniority'] = (TOO_SENIOR.test(job.title) && years < 7) || (SENIOR.test(job.title) && years < 3) ? 'stretch' : 'fit'
    const freshness = Math.max(0, 1 - ageHours / Math.max(opts.hours, 1))
    const score = Math.round(100 * (0.6 * Math.min(1, skillScore) + 0.15 * titleScore + 0.15 * (seniority === 'fit' ? 1 : 0.3) + 0.1 * freshness))

    scored.push({
      ...job,
      // Kept long enough for ATS analysis of the full posting.
      description: job.description.slice(0, 15_000),
      roles,
      score,
      matchedSkills,
      missingSkills,
      seniority,
      ageHours: Math.max(0, Math.round(ageHours * 10) / 10),
      isNew: isNew(job.id)
    })
  }
  return scored.sort((a, b) => b.score - a.score || a.ageHours - b.ageHours)
}

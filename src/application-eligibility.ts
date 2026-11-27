import { adapterFor } from './application-adapters/index.ts'
import { atsScoreExact, hasEvidence, termInText } from './ats.ts'
import { titleRoles } from './match.ts'
import type { AutoApplySettings, EligibilityCheck, EligibilityDecision, JobRecord, ScoredJob, Settings } from './types.ts'

export interface EligibilityContext {
  settings: Settings
  /** The text the analysis was scored against (structured resume if available). */
  resumeText: string | null
  yearsExperience: number | null
  /** The uploaded resume file is stored and is a real PDF or DOCX. */
  hasResumeFile: boolean
  /** An existing application for the same vacancy, described in words. */
  duplicateOf: string | null
}

const MIN_KEYWORDS = 8
const MIN_DESCRIPTION = 300
const HOUR = 3_600_000

/**
 * The experience a posting asks for, in years: the largest lower bound among
 * phrases like "3+ years of experience" or "2-4 yrs experience in Node.js".
 */
export function requiredYears(description: string): number | null {
  const found = [
    ...description.matchAll(/(?:minimum|min\.?|at least)?\s*(\d{1,2})(?:\.\d)?\s*(?:\+|plus)?\s*(?:(?:-|–|to)\s*\d{1,2}\s*\+?\s*)?(?:years?|yrs?)\b(?=[^.\n]{0,60}\bexperience)/gi),
    ...description.matchAll(/experience\s*(?:of|:)?\s*(\d{1,2})\s*(?:\+|plus)?\s*(?:(?:-|–|to)\s*\d{1,2}\s*)?(?:years?|yrs?)\b/gi)
  ]
    .map((m) => Number(m[1]))
    .filter((n) => n > 0 && n <= 15)
  return found.length ? Math.max(...found) : null
}

const DEGREES = {
  phd: { job: /\bph\.?\s?d\b|doctorate/i, resume: /\bph\.?\s?d\b|doctor(ate| of philosophy)/i, label: 'a PhD' },
  master: { job: /\bmaster'?s\b|\bm\.?\s?tech\b|\bm\.?\s?s\.?\s+in\b|\bmca\b/i, resume: /\bmaster|\bm\.?\s?tech\b|\bm\.?\s?sc\b|\bmca\b|\bm\.?\s?s\.?\b|\bm\.?\s?e\.?\b/i, label: "a master's degree" },
  bachelor: {
    job: /\bbachelor'?s\b|\bb\.?\s?tech\b|\bb\.?\s?e\.?\b|\bundergraduate degree\b|\bdegree in (computer|engineering|information)/i,
    resume: /\bbachelor|\bb\.?\s?tech\b|\bb\.?\s?e\.?\b|\bb\.?\s?sc\b|\bbca\b|\bb\.?\s?s\.?\b/i,
    label: "a bachelor's degree"
  }
} as const

/**
 * A degree the posting makes mandatory: mentioned with "required", "must" or
 * "minimum" in the same sentence, and not softened by "or equivalent".
 */
export function requiredDegree(description: string): keyof typeof DEGREES | null {
  for (const sentence of description.split(/(?<=[.!?\n])\s+/)) {
    if (!/\b(required|must|mandatory|minimum)\b/i.test(sentence) || /equivalent|preferred|nice to have|plus\b/i.test(sentence)) continue
    for (const level of ['phd', 'master', 'bachelor'] as const) if (DEGREES[level].job.test(sentence)) return level
  }
  return null
}

/** Explicit restrictions that rule out an applicant in India. */
// Country names are case-insensitive; "US" is matched in capitals only, so "contact us only" is not a restriction.
const ABROAD = String.raw`(?:U\.S\.|USA|US|(?i:united states|uk|u\.k\.|united kingdom|eu|europe|emea|canada|latam|americas|north america|latin america|australia|germany|ireland|singapore))`
const RESTRICTIONS: [RegExp, string][] = [
  [new RegExp(String.raw`\b${ABROAD}[\s-]+(?i:only|based only|residents only)\b`), 'limited to applicants in another region'],
  [new RegExp(String.raw`\b(?i:must (?:be|reside|live)\s+(?:located |based |residing )?in (?:the )?)${ABROAD}\b`), 'requires living outside India'],
  [new RegExp(String.raw`\b(?i:(?:authori[sz]ed|eligible|legally able|permitted|right) to work in (?:the )?)${ABROAD}\b`), 'requires work authorization in another country'],
  [/\b(?:US|U\.S\.) [Cc]itizen(?:ship)?\b|\b(?:green card|security clearance|clearance required)\b/i, 'requires citizenship or a security clearance']
]

const INDIA =
  /\bindia\b|bengaluru|bangalore|hyderabad|pune|mumbai|delhi|gurgaon|gurugram|noida|chennai|kolkata|ahmedabad|jaipur|indore|bhopal|gwalior|chandigarh|kochi|coimbatore|thiruvananthapuram|trivandrum/i
const WORLDWIDE = /\b(worldwide|anywhere in the world|work from anywhere|fully remote,? (anywhere|global)|global(ly)? remote|remote[\s-]+(global|worldwide|anywhere))\b|^\s*(anywhere|worldwide|global)\s*$/i
const OPEN_TO_INDIA =
  /\b(candidates|applicants|engineers|developers|people|anyone|residents|talent)\s+(who are\s+)?(based |located |residing |living )?in india\b|\bindia[\s-]+(remote|based candidates)\b|\bremote[\s,(-]+india\b|\bhire in india\b/i
const REGION_ONLY = /\b(apac|asia|emea|europe|americas|latam|north america|us|usa|united states|uk|canada|australia|germany)\b/i

export interface LocationEligibility {
  ok: boolean
  /** Unclear: route to manual review instead of rejecting. */
  unclear: boolean
  mode: 'onsite' | 'hybrid' | 'remote' | 'worldwide' | null
  detail: string
}

/**
 * Whether someone living in India can take this job. "Remote" on its own is
 * not enough: the posting must be in India, say it is open to India, or be
 * worldwide with no restriction that excludes India.
 */
export function indiaEligibility(job: Pick<ScoredJob, 'location' | 'remote' | 'description'>, allow: AutoApplySettings): LocationEligibility {
  const loc = job.location.trim()
  const text = `${loc}\n${job.description.slice(0, 6000)}`
  const restriction = RESTRICTIONS.find(([re]) => re.test(text))
  if (restriction) return { ok: false, unclear: false, mode: null, detail: `${loc || 'Location not stated'}: the posting ${restriction[1]}` }
  const relocation = text.match(/\b[Rr]elocat\w*\s+to\s+([A-Z][\w ,]{2,40})/)
  if (relocation && !INDIA.test(relocation[1])) return { ok: false, unclear: false, mode: null, detail: `Requires relocating to ${relocation[1].trim()}` }

  const remote = job.remote || /\bremote\b|work from home|\bwfh\b/i.test(loc)
  if (INDIA.test(loc)) {
    const mode = remote ? 'remote' : /\bhybrid\b/i.test(loc) || /\bhybrid\b/i.test(job.description.slice(0, 3000)) ? 'hybrid' : 'onsite'
    const allowed = mode === 'remote' ? allow.allowIndiaRemote : mode === 'hybrid' ? allow.allowIndiaHybrid : allow.allowIndiaOnsite
    return { ok: allowed, unclear: false, mode, detail: allowed ? `${loc}: India, ${mode}` : `${loc}: India ${mode} roles are turned off in your settings` }
  }
  if (!remote) return { ok: false, unclear: false, mode: null, detail: `${loc || 'Location not stated'}: not in India` }
  if (OPEN_TO_INDIA.test(text)) {
    return { ok: allow.allowIndiaRemote, unclear: false, mode: 'remote', detail: allow.allowIndiaRemote ? `${loc}: remote, open to India` : 'Remote roles in India are turned off in your settings' }
  }
  if (WORLDWIDE.test(text) && !REGION_ONLY.test(loc)) {
    const ok = allow.allowWorldwideRemoteOpenToIndia
    return { ok, unclear: false, mode: 'worldwide', detail: ok ? `${loc}: remote worldwide` : 'Worldwide remote roles are turned off in your settings' }
  }
  return { ok: false, unclear: true, mode: null, detail: `${loc || 'Remote'}: does not say it is open to applicants in India` }
}

/** The posting time to trust: the employer's own publish time, never a board date or an update. */
export function trustedPostedAt(job: ScoredJob): { at: number | null; detail: string } {
  if (job.postedAtSource === 'employer' && job.postedAt) return { at: job.postedAt, detail: 'employer' }
  if (typeof job.employerPostedAt === 'number') return { at: job.employerPostedAt, detail: "employer's tracking system" }
  const why: Record<string, string> = {
    'employer-date-only': 'the employer gives only a date, not a time',
    updated: 'only a last-updated time is available',
    board: 'only the job board date is known',
    estimated: 'only an estimate ("posted 3 hours ago") is known'
  }
  return { at: null, detail: why[job.postedAtSource ?? ''] ?? 'the original posting time is unknown' }
}

/** Unrounded: with a minimum of 40, 40.0 qualifies and 39.9 does not. */
export const meetsThreshold = (score: number, min: number): boolean => score >= min

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, '')

/**
 * Decides whether a job may be applied to automatically. Every check is
 * recorded so the dashboard can show exactly why a job was or was not
 * submitted. ATS scores are matching estimates, not a promise of interest.
 * Settings-wide conditions (on/off, dry run, pause, daily limit) are checked
 * separately by `canAutoApply`.
 */
export function checkEligibility(rec: JobRecord, ctx: EligibilityContext, now = Date.now()): EligibilityDecision {
  const s = ctx.settings
  const aa = s.autoApply
  const job = rec.job
  const a = rec.analysis
  const checks: EligibilityCheck[] = []
  const check = (key: string, ok: boolean, detail: string, manual = false): void => {
    checks.push({ key, ok, detail, ...(manual ? { manual } : {}) })
  }

  // 1. Posted within the window, by a timestamp the employer published.
  const posted = trustedPostedAt(job)
  if (posted.at === null) check('posted', false, `Posting time cannot be verified: ${posted.detail}`)
  else {
    const age = (now - posted.at) / HOUR
    const maxAge = Math.min(aa.jobMaxAgeHours, 24)
    check('posted', age >= -1 && age <= maxAge, age <= maxAge ? `Posted ${Math.max(0, Math.round(age))} h ago (${posted.detail})` : `Posted ${Math.round(age)} h ago; must be within ${maxAge} h`)
  }

  // 2. The score must come from a completed AI keyword analysis of the real posting.
  check('analysis', Boolean(a?.ai), a?.ai ? 'AI keyword analysis completed' : a ? 'Only the basic (non-AI) analysis is available; add OPENAI_API_KEY' : 'Not analyzed yet')
  check('description', job.description.length >= MIN_DESCRIPTION, job.description.length >= MIN_DESCRIPTION ? 'Full job description available' : 'Job description is missing or too short to verify')
  const keywords = a?.keywords ?? []
  const required = keywords.filter((k) => k.importance === 'required')
  const enough = keywords.length >= MIN_KEYWORDS && required.length > 0
  check('requirements', enough, enough ? `${keywords.length} keywords extracted, ${required.length} required` : `Too few requirements extracted (${keywords.length} keywords, ${required.length} required)`)

  // 3. Every skill counted as matched must be traceable to the resume; the score is recomputed, unrounded.
  //    A missing required skill or degree blocks the job whatever the score.
  let score: number | null = null
  if (a?.ai && ctx.resumeText) {
    const text = ctx.resumeText
    const unverified = keywords.filter((k) => k.inResume && !termInText(k.term, text) && !hasEvidence(k.evidence, text)).map((k) => k.term)
    check('evidence', unverified.length === 0, unverified.length ? `Matched without proof in your resume: ${unverified.join(', ')}` : 'Every matched skill is found in your resume')
    score = atsScoreExact(keywords, text)
    const shown = Math.round(score * 10) / 10
    const current = Math.round(score) === a.atsScore
    check(
      'score',
      current && meetsThreshold(score, aa.minAtsScore),
      !current
        ? `Analysis is out of date (your resume changed: ${a.atsScore}% then, ${shown}% now). Analyze again.`
        : meetsThreshold(score, aa.minAtsScore)
          ? `Initial ATS match ${shown}% (at least ${aa.minAtsScore}%)`
          : `Initial ATS match ${shown}% (needs at least ${aa.minAtsScore}%)`
    )
    const missing = required.filter((k) => !termInText(k.term, text) && !hasEvidence(k.evidence, text)).map((k) => k.term)
    check('mandatory', missing.length === 0, missing.length ? `Missing required: ${missing.join(', ')}` : 'All required skills found in your resume')
    const degree = requiredDegree(job.description)
    if (degree) {
      const has = DEGREES[degree].resume.test(text)
      check('education', has, has ? `Requires ${DEGREES[degree].label}: on your resume` : `Requires ${DEGREES[degree].label}, which your resume does not show`)
    } else check('education', true, 'No mandatory degree stated')
  } else {
    check('evidence', false, ctx.resumeText ? 'No AI analysis to verify' : 'No resume uploaded')
    check('score', false, 'No verified ATS score')
    check('mandatory', false, 'Required qualifications not checked')
  }

  // 4. Experience, seniority, location, role.
  const needed = requiredYears(job.description)
  const years = ctx.yearsExperience
  if (needed === null) check('experience', true, 'No minimum experience stated')
  else if (years === null) check('experience', false, `Asks for ${needed}+ years; your experience could not be read from the resume`)
  else check('experience', years + 0.5 >= needed, `Asks for ${needed}+ years; you have about ${years}`)
  check('seniority', job.seniority === 'fit', job.seniority === 'fit' ? 'Seniority fits' : 'Title is more senior than your experience')
  const where = indiaEligibility(job, aa)
  check('location', where.ok, where.detail, where.unclear)
  const roles = titleRoles(job.title).filter((r) => s.search.roles.includes(r))
  check('role', roles.length > 0, roles.length ? `Matches your roles (${roles.join(', ')})` : 'Title is not one of your target roles')

  // 5. Your exclusions and duplicates.
  const excluded = aa.excludedCompanies.find((c) => c.trim() && norm(job.company).includes(norm(c)))
  check('company', !excluded, excluded ? `${job.company} is on your exclusion list` : 'Company not excluded')
  const applied = rec.status === 'applied'
  check('duplicate', !applied && !ctx.duplicateOf, applied ? 'Already applied to this job' : ctx.duplicateOf ? `Already applied: ${ctx.duplicateOf}` : 'No earlier application for this vacancy')

  // 6. What the application needs.
  check('resume', ctx.hasResumeFile, ctx.hasResumeFile ? 'Your verified resume file is stored' : 'Upload your resume again so the file can be attached')
  const ap = s.applicant
  const missingDetails = (['firstName', 'lastName', 'email', 'phone'] as const).filter((k) => !ap[k].trim())
  check('applicant', missingDetails.length === 0, missingDetails.length ? `Application details missing: ${missingDetails.join(', ')} (Settings)` : 'Your contact details are filled in')
  const target = adapterFor(job)
  const platformOn = target ? aa.platforms[target.adapter.name] !== false : false
  check(
    'form',
    platformOn,
    !target
      ? 'Not on a supported application form (Greenhouse, Lever or Ashby); apply by hand'
      : platformOn
        ? `${target.adapter.name} application form`
        : `Auto-apply on ${target.adapter.name} is turned off in your settings`,
    true
  )

  const failed = checks.filter((c) => !c.ok)
  const route = failed.length === 0 ? 'auto' : failed.every((c) => c.manual) ? 'manual_review' : 'skip'
  return {
    eligible: route === 'auto',
    verifiedAtsScore: score,
    reasons: failed.map((c) => c.detail),
    requiresManualReview: route === 'manual_review',
    route,
    checks,
    decidedAt: now
  }
}

export interface RuntimeState {
  paused: boolean
  /** Submissions counted toward today's limit (including unknown outcomes). */
  usedToday: number
  usedTodayForCompany: number
}

/**
 * Whether an eligible job may be submitted right now: auto-apply on, not a
 * dry run, not paused, and within the daily limits.
 */
export function canAutoApply(decision: EligibilityDecision, settings: Settings, state: RuntimeState): { ok: boolean; reason: string | null } {
  const aa = settings.autoApply
  if (!decision.eligible) return { ok: false, reason: decision.reasons.join('; ') }
  if (!aa.enabled) return { ok: false, reason: 'Auto-apply is off' }
  if (aa.dryRun || !aa.autoSubmitSupportedForms) return { ok: false, reason: 'Dry run: nothing is submitted' }
  if (settings.paused) return { ok: false, reason: 'Automation is paused' }
  if (state.usedToday >= Math.min(aa.maxApplicationsPerDay, DAILY_CAP)) return { ok: false, reason: `Daily limit reached (${state.usedToday} today)` }
  if (state.usedTodayForCompany >= aa.maxApplicationsPerCompanyPerDay) return { ok: false, reason: 'Already applied to this company today' }
  return { ok: true, reason: null }
}

/** No setting can allow more than this many submissions per day. */
export const DAILY_CAP = 20

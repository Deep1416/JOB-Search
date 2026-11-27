import { aiAvailable, aiJson } from './ai.ts'
import { ALL_SKILLS, findSkills } from './skills.ts'
import type { JobAnalysis, Keyword, MasterResume, ScoredJob } from './types.ts'

const DESCRIPTION_CHARS = 12_000

const squash = (s: string): string => s.toLowerCase().replace(/[^a-z0-9+#.%]+/g, ' ').trim()

/** Whether a quote really appears in the resume (ignoring case, spacing and punctuation). */
export function hasEvidence(quote: string | undefined, resumeText: string): boolean {
  if (!quote || quote.trim().length < 3) return false
  return squash(resumeText).includes(squash(quote))
}

/** Dictionary skills use their aliases ("ReactJS" counts as React); other terms match as whole words. */
export function termInText(term: string, text: string): boolean {
  if (ALL_SKILLS.includes(term)) return findSkills(text).includes(term)
  const escaped = term.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  return new RegExp(`(?<![\\w+#])${escaped}(?![\\w+#])`, 'i').test(text)
}

/** Maps "ReactJS", "react.js" etc. to the dictionary name, so scores use one spelling. */
function canonical(term: string): string {
  const hits = findSkills(term)
  return hits.length === 1 && term.length <= 40 ? hits[0] : term.trim()
}

/** Weighted keyword coverage: required keywords count twice. Rounded for display. */
export function atsScore(keywords: Keyword[], text: string): number {
  return Math.round(atsScoreExact(keywords, text))
}

/** The same coverage, unrounded (auto-apply compares this, so 90.1 counts and 90.0 does not). */
export function atsScoreExact(keywords: Keyword[], text: string): number {
  let total = 0
  let found = 0
  for (const k of keywords) {
    const w = k.importance === 'required' ? 2 : 1
    total += w
    if (termInText(k.term, text)) found += w
  }
  return total ? (100 * found) / total : 0
}

export function masterToText(m: MasterResume): string {
  return [
    m.contact.name,
    m.headline,
    m.summary,
    ...m.skills.map((s) => `${s.category}: ${s.items.join(', ')}`),
    ...m.experience.flatMap((e) => [`${e.title} — ${e.company} | ${e.start} – ${e.end}`, ...e.bullets]),
    ...m.projects.flatMap((p) => [`${p.name} | ${p.tech}`, ...p.bullets]),
    ...m.education.map((e) => `${e.degree} — ${e.institution} | ${e.dates} ${e.details}`),
    ...m.achievements
  ].join('\n')
}

function finish(keywords: Keyword[], resumeText: string, suggestions: string[], ai: boolean): JobAnalysis {
  const unique = [...new Map(keywords.map((k) => [k.term.toLowerCase(), k])).values()]
  return {
    keywords: unique,
    atsScore: atsScore(unique, resumeText),
    matched: unique.filter((k) => termInText(k.term, resumeText)).map((k) => k.term),
    missing: unique.filter((k) => !termInText(k.term, resumeText)).map((k) => k.term),
    suggestions,
    ai,
    analyzedAt: Date.now()
  }
}

/** Without AI: the job's dictionary skills, all treated as required. */
export function analyzeHeuristic(job: ScoredJob, resumeText: string): JobAnalysis {
  const keywords = findSkills(`${job.title}\n${job.description}`).map((term) => ({
    term,
    importance: 'required' as const,
    inResume: termInText(term, resumeText)
  }))
  return finish(keywords, resumeText, [], false)
}

const ANALYSIS_SCHEMA = {
  type: 'object',
  properties: {
    keywords: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          term: { type: 'string' },
          importance: { type: 'string', enum: ['required', 'preferred'] },
          evidence: { type: 'string', description: 'Exact short quote from the resume showing this skill, or empty if absent' }
        },
        required: ['term', 'importance', 'evidence'],
        additionalProperties: false
      }
    },
    suggestions: { type: 'array', items: { type: 'string' } }
  },
  required: ['keywords', 'suggestions'],
  additionalProperties: false
} as const

const ANALYSIS_SYSTEM = `You compare a job description with a candidate's resume the way an applicant tracking system (ATS) would.
Extract the 12-25 keywords an ATS would screen for: hard skills, languages, frameworks, tools, platforms, methodologies, and role terms (e.g. "microservices", "system design"). Use the spelling from the job description. Skip soft skills and generic words.
Mark each keyword "required" or "preferred" based on how the job description presents it.
For "evidence", copy an exact short quote from the resume that shows the candidate has this skill; leave it empty if the resume does not show it. Never infer a skill the resume does not state or clearly demonstrate.
Suggestions: 3-6 concrete, honest ways to present existing experience better for this job (e.g. "Mention the Redis caching work in your summary"). Never suggest claiming skills or experience the resume does not show.`

export async function analyzeJob(job: ScoredJob, resumeText: string): Promise<JobAnalysis> {
  if (!aiAvailable()) return analyzeHeuristic(job, resumeText)
  const out = await aiJson<{ keywords: { term: string; importance: 'required' | 'preferred'; evidence: string }[]; suggestions: string[] }>({
    system: ANALYSIS_SYSTEM,
    user: `<job title="${job.title}" company="${job.company}">\n${job.description.slice(0, DESCRIPTION_CHARS)}\n</job>\n\n<resume>\n${resumeText}\n</resume>`,
    schema: ANALYSIS_SCHEMA,
    effort: 'low'
  })
  const keywords = out.keywords.map((k) => {
    const term = canonical(k.term)
    // Trust the model's claim only when its quote is really in the resume.
    const evidenced = hasEvidence(k.evidence, resumeText)
    return { term, importance: k.importance, inResume: evidenced || termInText(term, resumeText), ...(evidenced ? { evidence: k.evidence } : {}) }
  })
  return finish(keywords, resumeText, out.suggestions, true)
}

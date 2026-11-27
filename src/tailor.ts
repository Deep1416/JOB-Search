import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { aiJson } from './ai.ts'
import { atsScore, hasEvidence, masterToText } from './ats.ts'
import { DATA_DIR, newId } from './db.ts'
import { renderDocx, renderHtml, renderPdf } from './render.ts'
import { findSkills } from './skills.ts'
import type { JobAnalysis, MasterResume, ScoredJob, TailoredResume } from './types.ts'

export const ATS_TARGET = 80

interface Proposal {
  headline: string
  summary: string
  skills: { category: string; items: string[] }[]
  experience: { index: number; bullets: string[] }[]
  projects: { index: number; bullets: string[] }[]
  addedKeywords: { term: string; evidence: string }[]
  changes: string[]
}

const str = { type: 'string' } as const
const strs = { type: 'array', items: str } as const
const obj = (properties: Record<string, object>) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false })

const SCHEMA = obj({
  headline: str,
  summary: str,
  skills: { type: 'array', items: obj({ category: str, items: strs }) },
  experience: { type: 'array', items: obj({ index: { type: 'integer' }, bullets: strs }) },
  projects: { type: 'array', items: obj({ index: { type: 'integer' }, bullets: strs }) },
  addedKeywords: { type: 'array', items: obj({ term: str, evidence: str }) },
  changes: strs
})

const SYSTEM = `You tailor a candidate's resume to one job so it passes applicant tracking systems (ATS), using only what is true.

Hard rules:
- Never add a skill, tool, technology, metric, employer, title, date, degree or responsibility that the original resume does not state or clearly demonstrate. If the job asks for something the resume lacks, leave it out.
- Keep every number exactly as in the original bullet it came from. Do not invent or round metrics.
- You may: rewrite the headline and summary; reorder and regroup skills; use the job's spelling of a skill the resume already shows (e.g. "REST APIs" for "RESTful services"); rephrase, reorder, merge or drop bullets within the same role; choose and order the most relevant projects.
- For every keyword you add to the skills list that is not already listed there, put it in addedKeywords with an exact quote from the original resume that proves it.
- Keep it to one page: 3-5 bullets for the current role, 2-4 for older roles, up to 2 projects.
Aim for at least ${ATS_TARGET}% coverage of the job's ATS keywords within these rules; if that is impossible honestly, stay below it.
Experience entries refer to the original roles by index (0 = first role in the original). Include every role. "changes" lists what you changed, one short line each.`

/**
 * Applies the model's proposal to the master resume, rejecting anything that
 * adds skills or numbers the original does not contain. Company, title,
 * dates, education and contact details always come from the master.
 */
export function applyProposal(master: MasterResume, p: Proposal): { resume: MasterResume; warnings: string[] } {
  const original = masterToText(master)
  const originalSkills = new Set(findSkills(original))
  const warnings: string[] = []
  const newSkills = (text: string): string[] => findSkills(text).filter((s) => !originalSkills.has(s))
  const numbers = (text: string): string[] => (text.match(/(?<![A-Za-z\d])\d[\d,.]*/g) ?? []).map((n) => n.replace(/[,.]+$/, '').replace(/,/g, ''))
  const bulletsOk = (bullets: string[], source: string[]): string | null => {
    const sourceNumbers = new Set(numbers(source.join(' ')))
    for (const b of bullets) {
      const added = newSkills(b)
      if (added.length) return `adds ${added.join(', ')}`
      const invented = numbers(b).filter((n) => !sourceNumbers.has(n))
      if (invented.length) return `changes numbers (${invented.join(', ')})`
    }
    return null
  }

  // Headline and summary may only use numbers (years, metrics) that appear somewhere in the original.
  const originalNumbers = new Set(numbers(original))
  const text = (proposed: string, fallback: string, label: string): string => {
    const added = newSkills(proposed)
    if (!proposed.trim()) return fallback
    if (added.length) {
      warnings.push(`Kept the original ${label}: the rewrite added ${added.join(', ')}.`)
      return fallback
    }
    const invented = numbers(proposed).filter((n) => !originalNumbers.has(n))
    if (invented.length) {
      warnings.push(`Kept the original ${label}: the rewrite used numbers not in your resume (${invented.join(', ')}).`)
      return fallback
    }
    return proposed
  }

  const listed = new Set(master.skills.flatMap((s) => s.items.map((i) => i.toLowerCase())))
  const evidenced = new Set(p.addedKeywords.filter((k) => hasEvidence(k.evidence, original)).map((k) => k.term.toLowerCase()))
  for (const k of p.addedKeywords) {
    if (!evidenced.has(k.term.toLowerCase())) warnings.push(`Did not add "${k.term}": no proof of it in your resume.`)
  }
  const skills = p.skills
    .map((group) => ({
      category: group.category,
      items: group.items.filter((item) => {
        const ok = listed.has(item.toLowerCase()) || evidenced.has(item.toLowerCase()) || (findSkills(item).length > 0 && newSkills(item).length === 0)
        if (!ok) warnings.push(`Removed skill "${item}": not in your resume.`)
        return ok
      })
    }))
    .filter((g) => g.items.length > 0)

  const experience = master.experience.map((role, i) => {
    const proposed = p.experience.find((e) => e.index === i)?.bullets.filter((b) => b.trim()) ?? []
    if (proposed.length === 0) return role
    const problem = bulletsOk(proposed, role.bullets)
    if (problem) {
      warnings.push(`Kept the original bullets for ${role.title} at ${role.company}: the rewrite ${problem}.`)
      return role
    }
    return { ...role, bullets: proposed }
  })

  const seen = new Set<number>()
  const projects = p.projects.flatMap((proj) => {
    const source = master.projects[proj.index]
    if (!source || seen.has(proj.index)) return []
    seen.add(proj.index)
    const bullets = proj.bullets.filter((b) => b.trim())
    const problem = bulletsOk(bullets, source.bullets)
    if (problem) warnings.push(`Kept the original bullets for project ${source.name}: the rewrite ${problem}.`)
    return [{ ...source, bullets: problem || bullets.length === 0 ? source.bullets : bullets }]
  })

  return {
    resume: {
      contact: master.contact,
      headline: text(p.headline, master.headline, 'headline'),
      summary: text(p.summary, master.summary, 'summary'),
      skills: skills.length ? skills : master.skills,
      experience,
      projects: projects.length || master.projects.length === 0 ? projects : master.projects.slice(0, 2),
      education: master.education,
      achievements: master.achievements
    },
    warnings
  }
}

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40)

export async function tailorResume(master: MasterResume, job: ScoredJob, analysis: JobAnalysis): Promise<TailoredResume> {
  const original = masterToText(master)
  const proposal = await aiJson<Proposal>({
    system: SYSTEM,
    user:
      `<job title="${job.title}" company="${job.company}">\n${job.description.slice(0, 12_000)}\n</job>\n\n` +
      `<ats_keywords>\n${analysis.keywords.map((k) => `${k.term} (${k.importance}${k.inResume ? ', in resume' : ', NOT in resume'})`).join('\n')}\n</ats_keywords>\n\n` +
      `<original_resume_json>\n${JSON.stringify(master, null, 1)}\n</original_resume_json>`,
    schema: SCHEMA,
    effort: 'high'
  })
  const { resume, warnings } = applyProposal(master, proposal)

  const atsBefore = atsScore(analysis.keywords, original)
  const atsAfter = atsScore(analysis.keywords, masterToText(resume))
  if (atsAfter < ATS_TARGET) {
    const missing = analysis.keywords.filter((k) => !k.inResume).map((k) => k.term)
    warnings.push(
      `ATS match is ${atsAfter}%, below ${ATS_TARGET}%.` +
        (missing.length ? ` Reaching it would need skills your resume does not show: ${missing.slice(0, 8).join(', ')}.` : '')
    )
  }

  const id = newId()
  const dir = join(DATA_DIR, 'resumes')
  mkdirSync(dir, { recursive: true })
  const base = join(dir, `${safeName(resume.contact.name || 'Resume')}_${safeName(job.company)}_${id.slice(0, 8)}`)
  writeFileSync(`${base}.docx`, await renderDocx(resume))
  let pdf: string | null = null
  try {
    writeFileSync(`${base}.pdf`, await renderPdf(renderHtml(resume)))
    pdf = `${base}.pdf`
  } catch {
    // PDF needs Chrome; the DOCX is always produced.
  }

  return { id, jobId: job.id, createdAt: Date.now(), resume, atsBefore, atsAfter, changes: proposal.changes, warnings, files: { docx: `${base}.docx`, pdf } }
}

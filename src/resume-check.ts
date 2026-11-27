import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { extname } from 'node:path'
import { masterToText } from './ats.ts'
import { findSkills } from './skills.ts'
import type { MasterResume } from './types.ts'

/** A resume file is usable if it exists, is not empty, and really is a PDF or DOCX. */
export function validResumeFile(file: string | null | undefined): file is string {
  if (!file || !existsSync(file) || statSync(file).size < 200) return false
  const head = Buffer.alloc(5)
  const fd = openSync(file, 'r')
  try {
    readSync(fd, head, 0, 5, 0)
  } finally {
    closeSync(fd)
  }
  const ext = extname(file).toLowerCase()
  return (ext === '.pdf' && head.toString('latin1') === '%PDF-') || (ext === '.docx' && head.subarray(0, 2).toString('latin1') === 'PK')
}

/**
 * Rechecks a tailored resume against the original: same employers, titles,
 * dates, education, contact details and achievements; no skill and no number
 * (years, metrics) that the original does not contain.
 */
export function verifyTailored(master: MasterResume, tailored: MasterResume): string | null {
  const facts = (m: MasterResume) => JSON.stringify([m.contact, m.education, m.achievements, m.experience.map((e) => [e.company, e.title, e.start, e.end])])
  if (facts(master) !== facts(tailored)) return 'employers, titles, dates, education, achievements or contact details differ from your resume'
  const originalText = masterToText(master)
  const original = new Set(findSkills(originalText))
  const added = findSkills(masterToText(tailored)).filter((s) => !original.has(s))
  if (added.length) return `mentions skills not in your resume (${added.join(', ')})`
  const nums = (t: string) => (t.match(/(?<![A-Za-z\d])\d[\d,.]*/g) ?? []).map((n) => n.replace(/[,.]+$/, '').replace(/,/g, ''))
  const known = new Set(nums(originalText))
  const invented = [...new Set(nums(masterToText(tailored)).filter((n) => !known.has(n)))]
  return invented.length ? `uses numbers not in your resume (${invented.join(', ')})` : null
}

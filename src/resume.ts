import { extname } from 'node:path'
import mammoth from 'mammoth'
import { extractText, getDocumentProxy } from 'unpdf'
import { findSkills } from './skills.ts'
import type { Profile, Role } from './types.ts'

/** Extracts plain text from a PDF, DOCX or plain-text resume. */
export async function resumeText(data: Buffer, fileName: string): Promise<string> {
  const ext = extname(fileName).toLowerCase()
  let text: string
  if (ext === '.pdf') {
    const pdf = await getDocumentProxy(new Uint8Array(data))
    text = (await extractText(pdf, { mergePages: true })).text
  } else if (ext === '.docx') {
    text = (await mammoth.extractRawText({ buffer: data })).value
  } else if (ext === '.txt' || ext === '.md') {
    text = data.toString('utf8')
  } else {
    throw new Error('Upload the resume as a PDF, DOCX or TXT file.')
  }
  text = text.replace(/\r/g, '').trim()
  if (text.length < 100) throw new Error('Could not read text from this resume. If it is a scanned PDF, upload the DOCX instead.')
  return text
}

const MONTHS = 'jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec'

/** "3+ years of experience" if stated, otherwise the span of the dated roles. */
export function yearsOfExperience(text: string, now = new Date()): number | null {
  const stated = [...text.matchAll(/(\d{1,2}(?:\.\d)?)\s*\+?\s*(?:years?|yrs?)(?:\s+of)?\s+(?:\w+\s+){0,3}experience/gi)]
    .map((m) => Number(m[1]))
    .filter((n) => n > 0 && n <= 40)
  if (stated.length) return Math.max(...stated)

  const range = new RegExp(
    `(?:(${MONTHS})[a-z]*\\.?\\s+)?((?:19|20)\\d{2})\\s*(?:-|–|—|to)\\s*(present|current|now|(?:(?:${MONTHS})[a-z]*\\.?\\s+)?(?:19|20)\\d{2})`,
    'gi'
  )
  let earliest = Infinity
  for (const m of text.matchAll(range)) {
    // Job entries carry a month ("Jul 2023 – Present"); year-only spans are usually education.
    if (!m[1]) continue
    const month = MONTHS.split('|').indexOf(m[1].toLowerCase().slice(0, 3))
    earliest = Math.min(earliest, new Date(Number(m[2]), month).getTime())
  }
  if (!Number.isFinite(earliest)) return null
  return Math.max(0, Math.round(((now.getTime() - earliest) / (365.25 * 86_400_000)) * 10) / 10)
}

function guessName(text: string): string | null {
  const first = text.split('\n').map((l) => l.trim()).find(Boolean) ?? ''
  return /^[A-Za-z][A-Za-z.'-]*(?:\s+[A-Za-z][A-Za-z.'-]*){1,3}$/.test(first) ? first.replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\B\w+/g, (w) => w.toLowerCase()) : null
}

export function buildProfile(text: string): Profile {
  const skills = findSkills(text)
  const has = (...names: string[]): boolean => names.some((n) => skills.includes(n))
  const roles = new Set<Role>(['sde'])
  if (/full[\s-]?stack|mern|mean stack/i.test(text) || (has('React', 'Angular', 'Vue') && has('Node.js', 'Django', 'Spring Boot', 'FastAPI'))) {
    roles.add('fullstack')
  }
  if (/front[\s-]?end/i.test(text) || has('React', 'Angular', 'Vue', 'Next.js')) roles.add('frontend')
  if (/back[\s-]?end/i.test(text) || has('Node.js', 'Express', 'Django', 'Spring Boot', 'FastAPI', 'NestJS')) roles.add('backend')
  return {
    name: guessName(text),
    skills,
    yearsExperience: yearsOfExperience(text),
    suggestedRoles: [...roles]
  }
}

export interface ResumeContact {
  name: string | null
  email: string
  phone: string
  location: string
  linkedin: string
  github: string
}

/** Contact details from the resume header, found with patterns (no AI needed). */
export function contactFromText(text: string): ResumeContact {
  const email = text.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/)?.[0] ?? ''
  const phone = text.match(/(?:\+\d{1,3}[\s-]?)?(?:\d[\s-]?){9,11}\d/)?.[0]?.trim() ?? ''
  const link = (site: string): string => {
    const m = text.match(new RegExp(`(?:https?://)?(?:www\\.)?${site}\\.com/(?:in/)?[\\w-]+`, 'i'))?.[0]
    return m ? (m.startsWith('http') ? m : `https://${m}`) : ''
  }
  // The header line with the email usually reads "City, State, Country | phone | email".
  const header = text.split('\n').find((l) => (email && l.includes(email)) || (phone && l.includes(phone))) ?? ''
  const location = header.split(/[|•·]/).map((p) => p.trim()).find((p) => p.includes(',') && !/[@\d]/.test(p)) ?? ''
  return { name: guessName(text), email, phone, location, linkedin: link('linkedin'), github: link('github') }
}


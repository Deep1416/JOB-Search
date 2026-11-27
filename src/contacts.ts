import { contacts, logEvent, newId } from './db.ts'
import { getJson } from './sources/http.ts'
import type { Contact, ScoredJob } from './types.ts'

const PROSPEO = 'https://api.prospeo.io'

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
/** Addresses in postings that are not for candidates. */
const NOT_RECRUITING = /no-?reply|privacy|accommodat|legal|security|support|abuse|press|media|invoice|billing|gdpr|dpo|unsubscribe/i
const RECRUITING_TITLE = /recruit|talent|hiring|human resources|\bhr\b|people|staffing|sourc/i

/** Emails the employer published in the job description. */
export function emailsInDescription(job: ScoredJob): { email: string; title: string | null }[] {
  const found = [...new Set((job.description.match(EMAIL) ?? []).map((e) => e.toLowerCase().replace(/\.$/, '')))]
  return found
    .filter((e) => !NOT_RECRUITING.test(e))
    .map((email) => ({ email, title: RECRUITING_TITLE.test(email.split('@')[0]) ? 'Recruiting' : null }))
}

interface HunterEmail {
  value: string
  first_name: string | null
  last_name: string | null
  position: string | null
  department: string | null
  confidence: number | null
}

/**
 * Hunter.io domain search: professional addresses that Hunter found
 * published on the web, filtered to recruiting and HR roles.
 */
export async function hunterContacts(company: string): Promise<{ email: string; name: string | null; title: string | null; confidence: number | null }[]> {
  const key = process.env.HUNTER_API_KEY
  if (!key) return []
  const params = new URLSearchParams({ company, department: 'hr', limit: '10', api_key: key })
  const data = await getJson<{ data?: { emails?: HunterEmail[] } }>(`https://api.hunter.io/v2/domain-search?${params}`)
  return (data.data?.emails ?? [])
    .filter((e) => e.department === 'hr' || RECRUITING_TITLE.test(e.position ?? ''))
    .map((e) => ({
      email: e.value.toLowerCase(),
      name: [e.first_name, e.last_name].filter(Boolean).join(' ') || null,
      title: e.position,
      confidence: e.confidence
    }))
}

/** Recruiter titles searched on Prospeo (matched as "contains"). */
const RECRUITER_TITLES = ['Recruiter', 'Recruiting', 'Talent Acquisition', 'Talent Partner', 'Human Resources', 'HR Manager', 'HR Business Partner', 'People Partner', 'Hiring']
/** Verified emails revealed per job (each costs 1 Prospeo credit, plus 1 for the search). */
const PROSPEO_MAX_EMAILS = 2

interface ProspeoPerson {
  person_id?: string
  full_name?: string
  first_name?: string
  last_name?: string
  linkedin_url?: string
  current_job_title?: string
  email?: { email?: string; status?: string; revealed?: boolean }
}

async function prospeo<T>(path: string, body: unknown): Promise<T & { error?: boolean; error_code?: string }> {
  const res = await fetch(`${PROSPEO}${path}`, {
    method: 'POST',
    headers: { 'X-KEY': process.env.PROSPEO_API_KEY ?? '', 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000)
  })
  const data = (await res.json().catch(() => ({}))) as T & { error?: boolean; error_code?: string }
  if (res.ok || data.error_code === 'NO_MATCH' || data.error_code === 'NO_RESULTS') return data
  const messages: Record<string, string> = {
    PLAN_REQUIRED: "Prospeo's current plan does not include recruiter search",
    INSUFFICIENT_CREDITS: 'Prospeo credits are used up for this month',
    INVALID_API_KEY: 'Prospeo rejected the API key'
  }
  throw new Error(messages[data.error_code ?? ''] ?? `Prospeo error ${res.status}${data.error_code ? ` (${data.error_code})` : ''}`)
}

/**
 * Prospeo: finds people with recruiting or HR titles at the company, then
 * reveals verified work emails for the first few.
 */
export async function prospeoContacts(company: string): Promise<{ email: string; name: string | null; title: string | null; confidence: number | null }[]> {
  if (!process.env.PROSPEO_API_KEY) return []
  const search = await prospeo<{ results?: { person?: ProspeoPerson }[] }>('/search-person', {
    page: 1,
    filters: { company: { names: { include: [company] } }, person_job_title: { include: RECRUITER_TITLES, match_mode: 'CONTAINS' } }
  })
  const people = (search.results ?? []).map((r) => r.person).filter((p): p is ProspeoPerson => Boolean(p))
  const out: { email: string; name: string | null; title: string | null; confidence: number | null }[] = []
  for (const person of people) {
    if (out.length >= PROSPEO_MAX_EMAILS) break
    const data = person.person_id
      ? { person_id: person.person_id }
      : person.linkedin_url
        ? { linkedin_url: person.linkedin_url }
        : { full_name: person.full_name, company_name: company }
    const enriched = await prospeo<{ person?: ProspeoPerson }>('/enrich-person', { only_verified_email: true, data })
    const email = enriched.person?.email?.email ?? ''
    // Skip masked or unverified addresses.
    if (!email || email.includes('*') || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue
    const p = enriched.person ?? person
    out.push({
      email: email.toLowerCase(),
      name: p.full_name || [p.first_name, p.last_name].filter(Boolean).join(' ') || null,
      title: p.current_job_title ?? person.current_job_title ?? null,
      confidence: enriched.person?.email?.status === 'VERIFIED' ? 95 : null
    })
  }
  return out
}

/** Free check of a Prospeo key: plan and remaining credits. */
export async function prospeoAccount(): Promise<{ plan: string; remaining: number; renewsInDays: number }> {
  const res = await fetch(`${PROSPEO}/account-information`, { headers: { 'X-KEY': process.env.PROSPEO_API_KEY ?? '' }, signal: AbortSignal.timeout(15_000) })
  const body = (await res.json().catch(() => ({}))) as { error_code?: string; response?: Record<string, unknown> } & Record<string, unknown>
  if (!res.ok) throw new Error(body.error_code === 'INVALID_API_KEY' ? 'Prospeo rejected the API key' : `Prospeo error ${res.status}`)
  const d = (body.response ?? body) as Record<string, unknown>
  return { plan: String(d.current_plan ?? 'unknown'), remaining: Number(d.remaining_credits ?? 0), renewsInDays: Number(d.next_quota_renewal_days ?? 0) }
}

/** Finds and stores contacts for a job; returns all contacts known for it. */
export async function findContacts(job: ScoredJob): Promise<{ contacts: Contact[]; providerError?: string }> {
  const existing = new Set(contacts.list({ jobId: job.id }).map((c) => c.email))
  const add = (c: Omit<Contact, 'id' | 'jobId' | 'company' | 'createdAt'>): void => {
    if (existing.has(c.email)) return
    existing.add(c.email)
    contacts.put({ id: newId(), jobId: job.id, company: job.company, createdAt: Date.now(), ...c })
  }
  for (const e of emailsInDescription(job)) add({ email: e.email, name: null, title: e.title, source: 'job-description', confidence: null })

  const errors: string[] = []
  try {
    for (const h of await hunterContacts(job.company)) add({ ...h, source: 'hunter' })
  } catch (err) {
    errors.push(`Hunter: ${(err as Error).message}`)
  }
  try {
    for (const p of await prospeoContacts(job.company)) add({ ...p, source: 'prospeo' })
  } catch (err) {
    errors.push(`Prospeo: ${(err as Error).message}`)
  }
  const all = contacts.list({ jobId: job.id })
  logEvent('contacts', `Found ${all.length} contact(s) for ${job.company}`, { jobId: job.id })
  return { contacts: all, ...(errors.length ? { providerError: errors.join('; ') } : {}) }
}

export function addManualContact(job: ScoredJob, input: { email: string; name?: string; title?: string }): Contact {
  const email = input.email.trim().toLowerCase()
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.')
  return contacts.put({
    id: newId(),
    jobId: job.id,
    company: job.company,
    name: input.name?.trim() || null,
    email,
    title: input.title?.trim() || null,
    source: 'manual',
    confidence: null,
    createdAt: Date.now()
  })
}

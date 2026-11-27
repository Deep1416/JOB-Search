import { createHash } from 'node:crypto'
import { kvGet, kvSet } from '../db.ts'
import type { RawJob, Role } from '../types.ts'
import { getJson, htmlToText, toEpochMs } from './http.ts'

/** A job board: fetches recent listings for the selected roles. */
export interface Board {
  name: string
  /** Missing API keys: the board is skipped and reported, not failed. */
  missingConfig?: () => string | null
  fetch: (roles: Role[], hours: number) => Promise<RawJob[]>
}

const JSEARCH_EVERY_MS = 24 * 3_600_000

const ROLE_QUERIES: Record<Role, string> = {
  sde: 'software engineer',
  frontend: 'frontend developer',
  backend: 'backend developer',
  fullstack: 'full stack developer'
}

const remotive: Board = {
  name: 'Remotive',
  async fetch() {
    const data = await getJson<{ jobs: Record<string, unknown>[] }>('https://remotive.com/api/remote-jobs?category=software-dev')
    return data.jobs.map((j) => ({
      id: `remotive-${j.id}`,
      title: String(j.title ?? ''),
      company: String(j.company_name ?? ''),
      location: String(j.candidate_required_location ?? ''),
      remote: true,
      url: String(j.url ?? ''),
      postedAt: toEpochMs(j.publication_date),
      postedAtSource: 'board',
      description: htmlToText(j.description),
      source: 'Remotive',
      kind: 'job-board' as const,
      ...(j.salary ? { salary: String(j.salary) } : {})
    }))
  }
}

const remoteOk: Board = {
  name: 'RemoteOK',
  async fetch() {
    // The first element is a legal notice, not a job.
    const data = await getJson<Record<string, unknown>[]>('https://remoteok.com/api')
    return data
      .filter((j) => j.id && j.position)
      .map((j) => ({
        id: `remoteok-${j.id}`,
        title: String(j.position),
        company: String(j.company ?? ''),
        location: String(j.location ?? ''),
        remote: true,
        url: String(j.url ?? j.apply_url ?? ''),
        postedAt: toEpochMs(j.epoch ?? j.date),
        postedAtSource: 'board',
        description: `${htmlToText(j.description)}\n${Array.isArray(j.tags) ? j.tags.join(', ') : ''}`,
        source: 'RemoteOK',
        kind: 'job-board' as const,
        ...(Number(j.salary_min) > 0 ? { salary: `$${j.salary_min}–$${j.salary_max}` } : {})
      }))
  }
}

const jobicy: Board = {
  name: 'Jobicy',
  async fetch() {
    const data = await getJson<{ jobs: Record<string, unknown>[] }>('https://jobicy.com/api/v2/remote-jobs?count=100&industry=engineering')
    return data.jobs.map((j) => ({
      id: `jobicy-${j.id}`,
      title: htmlToText(j.jobTitle),
      company: String(j.companyName ?? ''),
      location: String(j.jobGeo ?? ''),
      remote: true,
      url: String(j.url ?? ''),
      postedAt: toEpochMs(j.pubDate),
      postedAtSource: 'board',
      description: htmlToText(j.jobDescription),
      source: 'Jobicy',
      kind: 'job-board' as const
    }))
  }
}

const himalayas: Board = {
  name: 'Himalayas',
  async fetch() {
    const data = await getJson<{ jobs: Record<string, unknown>[] }>('https://himalayas.app/jobs/api?limit=100')
    return data.jobs.map((j) => {
      const restrictions = Array.isArray(j.locationRestrictions) ? (j.locationRestrictions as string[]) : []
      return {
        id: `himalayas-${j.guid}`,
        title: String(j.title ?? ''),
        company: String(j.companyName ?? ''),
        location: restrictions.length ? restrictions.join(', ') : 'Worldwide',
        remote: true,
        url: String(j.applicationLink ?? j.guid ?? ''),
        postedAt: toEpochMs(j.pubDate),
        postedAtSource: 'board',
        description: htmlToText(j.description),
        source: 'Himalayas',
        kind: 'job-board' as const
      }
    })
  }
}

/**
 * JSearch (RapidAPI) reads Google for Jobs, which indexes LinkedIn, Indeed,
 * Naukri, Glassdoor, Foundit, Instahyre and many company sites.
 */
const jsearch: Board = {
  name: 'JSearch (LinkedIn, Indeed, Naukri, Glassdoor…)',
  missingConfig: () => {
    if (!process.env.JSEARCH_API_KEY) return 'Set JSEARCH_API_KEY to include LinkedIn, Indeed, Naukri and Glassdoor'
    // The free plan allows about 200 requests a month: run once a day, at most 5 requests.
    const wait = kvGet<number>('jsearchLastRun', 0) + JSEARCH_EVERY_MS - Date.now()
    return wait > 0 ? `Runs once a day to stay within the free plan; next in ${Math.ceil(wait / 3_600_000)} h` : null
  },
  async fetch(roles, hours) {
    const datePosted = hours <= 24 ? 'today' : hours <= 72 ? '3days' : 'week'
    // One India search per role, plus one for remote work (v5 filters with work_from_home).
    const queries: Record<string, string>[] = [
      ...roles.map((r) => ({ query: `${ROLE_QUERIES[r]} in India` })),
      { query: 'software developer', work_from_home: 'true' }
    ]
    const pages = await Promise.all(
      queries.map((q) =>
        getJson<{ data?: { jobs?: Record<string, unknown>[] } }>(
          `https://jsearch.p.rapidapi.com/search-v2?${new URLSearchParams({ ...q, num_pages: '1', country: 'in', date_posted: datePosted })}`,
          { headers: { 'x-rapidapi-key': process.env.JSEARCH_API_KEY ?? '', 'x-rapidapi-host': 'jsearch.p.rapidapi.com' } },
          30_000
        )
      )
    )
    kvSet('jsearchLastRun', Date.now())
    return pages.flatMap((p) =>
      (p.data?.jobs ?? []).map((j) => {
        const publisher = String(j.job_publisher ?? 'Google Jobs')
        const min = Number(j.job_min_salary)
        const max = Number(j.job_max_salary)
        return {
          // v5 job ids are ~400 characters; a short stable hash keeps links readable.
          id: `jsearch-${createHash('sha1').update(String(j.job_id)).digest('hex').slice(0, 16)}`,
          title: String(j.job_title ?? ''),
          company: String(j.employer_name ?? ''),
          location: [j.job_city, j.job_state, j.job_country === 'IN' ? 'India' : j.job_country].filter(Boolean).join(', '),
          remote: Boolean(j.job_is_remote),
          url: String(j.job_apply_link ?? ''),
          postedAt: toEpochMs(j.job_posted_at_timestamp ?? j.job_posted_at_datetime_utc),
          // Google for Jobs' estimate ("3 hours ago"), not the employer's record.
          postedAtSource: 'estimated',
          description: String(j.job_description ?? ''),
          source: `${publisher} (via JSearch)`,
          kind: 'job-board' as const,
          links: [j.job_apply_link, ...(Array.isArray(j.apply_options) ? (j.apply_options as { apply_link?: string }[]).map((o) => o.apply_link) : [])].filter(
            (l): l is string => typeof l === 'string'
          ),
          ...(min > 0 ? { salary: `${j.job_salary_currency ?? ''} ${min}–${max} ${j.job_salary_period ?? ''}`.trim() } : {})
        }
      })
    )
  }
}

const adzuna: Board = {
  name: 'Adzuna India',
  missingConfig: () => (process.env.ADZUNA_APP_ID && process.env.ADZUNA_APP_KEY ? null : 'Set ADZUNA_APP_ID and ADZUNA_APP_KEY to include Adzuna'),
  async fetch(roles, hours) {
    const pages = await Promise.all(
      roles.map((r) =>
        getJson<{ results?: Record<string, unknown>[] }>(
          `https://api.adzuna.com/v1/api/jobs/in/search/1?${new URLSearchParams({
            app_id: process.env.ADZUNA_APP_ID ?? '',
            app_key: process.env.ADZUNA_APP_KEY ?? '',
            what: ROLE_QUERIES[r],
            max_days_old: String(Math.max(1, Math.ceil(hours / 24))),
            results_per_page: '50',
            'content-type': 'application/json'
          })}`
        )
      )
    )
    return pages.flatMap((p) =>
      (p.results ?? []).map((j) => {
        const company = j.company as { display_name?: string } | undefined
        const location = j.location as { display_name?: string } | undefined
        return {
          id: `adzuna-${j.id}`,
          title: htmlToText(j.title),
          company: company?.display_name ?? '',
          location: `${location?.display_name ?? ''}, India`,
          remote: /remote|work from home/i.test(`${j.title} ${location?.display_name}`),
          url: String(j.redirect_url ?? ''),
          postedAt: toEpochMs(j.created),
          postedAtSource: 'board',
          description: htmlToText(j.description),
          source: 'Adzuna',
          kind: 'job-board' as const,
          ...(Number(j.salary_min) > 0 ? { salary: `₹${j.salary_min}–₹${j.salary_max}` } : {})
        }
      })
    )
  }
}

export const BOARDS: Board[] = [remotive, remoteOk, jobicy, himalayas, jsearch, adzuna]

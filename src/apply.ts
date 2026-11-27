import { readFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { chromium, type BrowserContext, type Frame, type Page } from 'playwright-core'
import { adapterFor, CONFIRMATION_TEXT } from './application-adapters/index.ts'
import { addAttachment } from './attachments.ts'
import { applications, DATA_DIR, getSettings, jobs, logEvent } from './db.ts'
import { resumeFileName } from './finder.ts'
import type { Application, ScoredJob, Settings } from './types.ts'

/**
 * Opens the job's application form in Chrome, fills the standard fields and
 * attaches the tailored resume. `autofillApplication` never presses Submit:
 * you review custom questions and submit yourself, and the app records the
 * application when the confirmation page appears. `openForm` is the same
 * browser for the auto-apply worker (see auto-apply.ts), which submits only
 * when every check passes.
 */

let context: BrowserContext | null = null

async function browser(): Promise<BrowserContext> {
  if (context) return context
  // A separate Chrome profile so logins (e.g. to job sites) persist between runs.
  context = await chromium.launchPersistentContext(join(DATA_DIR, 'browser-profile'), {
    channel: 'chrome',
    headless: process.env.JOB_FINDER_HEADLESS === '1',
    viewport: null
  })
  context.on('close', () => {
    context = null
  })
  return context
}

/** The open browser, if any (used by tests). */
export function browserContext(): BrowserContext | null {
  return context
}

/** Greenhouse shows the form on the job page; Lever and Ashby on a sub-page. */
export function applicationUrl(job: ScoredJob): string {
  const target = adapterFor(job)
  if (target) return target.adapter.formUrl(target.url)
  const url = new URL(job.url)
  if (url.hostname === 'jobs.lever.co' && !url.pathname.endsWith('/apply')) url.pathname += '/apply'
  if (url.hostname === 'jobs.ashbyhq.com' && !url.pathname.endsWith('/application')) url.pathname += '/application'
  return url.toString()
}

type FieldKey = keyof Settings['applicant'] | 'fullName'

/** Order matters: the first matching rule wins. */
const RULES: [FieldKey, RegExp][] = [
  ['firstName', /first.?name|given.?name|\bfname\b/],
  ['lastName', /last.?name|surname|family.?name|\blname\b/],
  ['email', /e-?mail/],
  ['phone', /phone|mobile|contact.?number/],
  ['linkedin', /linkedin/],
  ['github', /github/],
  ['portfolio', /portfolio|website|personal.?site|blog/],
  ['noticePeriod', /notice.?period/],
  ['currentCtc', /current.?(ctc|salary|compensation)/],
  ['expectedCtc', /expected.?(ctc|salary|compensation)|salary.?expectation|desired.?salary/],
  ['currentCompany', /current.?(company|employer|organi[sz]ation)/],
  ['location', /^location|current.?location|\bcity\b|where are you (located|based)/],
  ['fullName', /full.?name|your.?name|^name\b|candidate.?name/]
]

export function fieldFor(descriptor: string): FieldKey | null {
  const d = descriptor.toLowerCase().replace(/\s+/g, ' ').trim()
  return RULES.find(([, re]) => re.test(d))?.[0] ?? null
}

/** An answer you saved for a custom question, matched by a phrase in the question. */
export function savedAnswer(descriptor: string, answers: { question: string; answer: string }[]): string | null {
  const d = descriptor.toLowerCase().replace(/\s+/g, ' ')
  return answers.find((a) => a.question.trim() && a.answer.trim() && d.includes(a.question.toLowerCase().replace(/\s+/g, ' ').trim()))?.answer.trim() ?? null
}

interface FieldInfo {
  index: number
  type: string
  descriptor: string
  /** The question as shown on the form. */
  label: string
  empty: boolean
  required: boolean
  /** File inputs: accepted types, e.g. ".pdf,.docx". */
  accept: string
  options: string[]
  combobox: boolean
  /** Radio groups: the shared name. */
  name: string
}

async function scanFields(frame: Frame): Promise<FieldInfo[]> {
  return frame.evaluate(() => {
    const els = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>('input, textarea, select')]
    const seenGroups = new Set<string>()
    return els.flatMap((el, index) => {
      const type = (el.getAttribute('type') ?? el.tagName).toLowerCase()
      if (['hidden', 'submit', 'button', 'search', 'image', 'reset'].includes(type)) return []
      if (type !== 'file' && el.offsetParent === null) return []
      el.setAttribute('data-jf', String(index))
      const label =
        (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)?.textContent) ||
        el.closest('label')?.textContent ||
        el.closest('[class*="field"], [class*="question"], .application-question, fieldset')?.querySelector('label, legend')?.textContent ||
        ''
      const descriptor = [label, el.getAttribute('aria-label'), el.getAttribute('name'), el.id, el.getAttribute('placeholder')].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
      const required = el.required || el.getAttribute('aria-required') === 'true'
      if (type === 'checkbox' || type === 'radio') {
        // One entry per group: "empty" when nothing in the group is checked.
        const name = el.getAttribute('name') ?? `#${index}`
        if (seenGroups.has(name)) return []
        seenGroups.add(name)
        const group = type === 'radio' ? [...document.querySelectorAll<HTMLInputElement>(`input[type="radio"][name="${CSS.escape(name)}"]`)] : [el as HTMLInputElement]
        const groupRequired = group.some((g) => g.required || g.getAttribute('aria-required') === 'true')
        const legend = el.closest('fieldset')?.querySelector('legend')?.textContent ?? ''
        return [{
          index, type, descriptor: `${legend} ${descriptor}`.trim(), label: (legend || label).replace(/\s+/g, ' ').trim(), empty: !group.some((g) => g.checked), required: groupRequired,
          accept: '',
          // Inline callback: named functions here would not survive the TypeScript loader inside the page.
          options: type === 'radio' ? group.map((g) => ((g.id && document.querySelector(`label[for="${CSS.escape(g.id)}"]`)?.textContent) || g.closest('label')?.textContent || g.value || '').replace(/\s+/g, ' ').trim()) : [],
          combobox: false, name: el.getAttribute('name') ?? ''
        }]
      }
      const options = el instanceof HTMLSelectElement ? [...el.options].map((o) => o.textContent?.trim() ?? '') : []
      const empty = el instanceof HTMLSelectElement ? !el.value : type === 'file' ? !(el as HTMLInputElement).files?.length : !el.value
      return [{ index, type, descriptor, label: label.replace(/\s+/g, ' ').trim(), empty, required, accept: el.getAttribute('accept') ?? '', options, combobox: el.getAttribute('role') === 'combobox', name: '' }]
    })
  })
}

/**
 * In-page check for a verification challenge a person must solve (an
 * invisible reCAPTCHA badge alone is not one). A string, so the TypeScript
 * loader cannot add helpers that do not exist in the browser.
 */
const CAPTCHA_SCRIPT = `(() => {
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 30 && r.height > 30 && getComputedStyle(el).visibility !== 'hidden' }
  const frame = [...document.querySelectorAll('iframe')].some((f) =>
    /recaptcha\\/(api2|enterprise)\\/(anchor|bframe)|hcaptcha\\.com|challenges\\.cloudflare\\.com/.test(f.src) && visible(f) && !f.closest('.grecaptcha-badge'))
  // Bot walls (DataDome) block the page itself.
  const wall = [...document.querySelectorAll('iframe, script')].some((x) => /captcha-delivery\\.com/.test(x.src || ''))
  return frame || wall || [...document.querySelectorAll('.g-recaptcha:not(.grecaptcha-badge), .h-captcha, .cf-turnstile')].some(visible)
})()`

/** A sign-in or one-time-code step (MFA): the app never handles these. */
const SIGN_IN_SCRIPT = `(() => [...document.querySelectorAll('input')].some((el) => el.offsetParent !== null && (
  el.type === 'password' || el.autocomplete === 'one-time-code' ||
  /verification code|one[- ]time (pass)?code|\\botp\\b|security code/i.test((el.labels?.[0]?.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.placeholder || '')))))()`

async function anyFrame(page: Page, script: string): Promise<boolean> {
  for (const frame of page.frames()) {
    if (await frame.evaluate<boolean>(script).catch(() => false)) return true
  }
  return false
}

const hasCaptcha = (page: Page): Promise<boolean> => anyFrame(page, CAPTCHA_SCRIPT)

/**
 * Picks an option in a searchable dropdown (e.g. Greenhouse's): types the
 * answer and clicks the option whose text is exactly that answer. Anything
 * less than an exact match is left empty.
 */
async function chooseComboOption(frame: Frame, el: ReturnType<Frame['locator']>, answer: string): Promise<boolean> {
  try {
    await el.click({ timeout: 3000 })
    await el.fill(answer, { timeout: 3000 })
    await frame.waitForTimeout(900)
    const options = frame.locator('[role="option"]:visible')
    const texts = (await options.allInnerTexts()).map((t) => t.replace(/\s+/g, ' ').trim().toLowerCase())
    const i = texts.indexOf(answer.trim().toLowerCase())
    if (i < 0) {
      await el.fill('').catch(() => undefined)
      await el.press('Escape').catch(() => undefined)
      return false
    }
    await options.nth(i).click({ timeout: 3000 })
    return true
  } catch {
    return false
  }
}

const RESUME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain'
}

const extOk = (file: string, accept: string): boolean =>
  !accept.trim() || accept.split(',').some((a) => {
    const t = a.trim().toLowerCase()
    return t === extname(file).toLowerCase() || (t === 'application/pdf' && file.endsWith('.pdf')) || (t.includes('word') && file.endsWith('.docx'))
  })

const question = (f: FieldInfo): string => (f.label || f.descriptor).replace(/\s*\*\s*$/, '').slice(0, 160)

export interface FillInput {
  values: Partial<Record<FieldKey, string>>
  /** Resume files in order of preference; the first the form accepts is attached. */
  resumeFiles: string[]
  answers: { question: string; answer: string }[]
}

export interface FillReport {
  filled: string[]
  /** Required questions still empty: they need your answer. */
  unresolved: string[]
  resumeAttached: string | null
  captcha: boolean
  /** A sign-in or verification-code step is shown. */
  signIn: boolean
}

/** Fills every frame of the page. Fields that already have a value are left alone. */
export async function fillForm(page: Page, input: FillInput): Promise<FillReport> {
  const filled: string[] = []
  const unresolved: string[] = []
  let resumeAttached: string | null = null
  for (const frame of page.frames()) {
    let fields: FieldInfo[]
    try {
      fields = await scanFields(frame)
    } catch {
      continue // cross-origin or detached frame
    }
    const fileInputs = fields.filter((x) => x.type === 'file')
    for (const f of fields) {
      const el = frame.locator(`[data-jf="${f.index}"]`)
      if (f.type === 'file') {
        const isResume = /resume|cv/i.test(f.descriptor) || fileInputs.length === 1
        const file: string | undefined = isResume && !resumeAttached ? input.resumeFiles.find((r) => extOk(r, f.accept)) : undefined
        if (file) {
          // Employers receive it as "<your name>.pdf" / ".docx", not the stored file's name.
          await el.setInputFiles({ name: resumeFileName(file), mimeType: RESUME_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream', buffer: readFileSync(file) }).catch(() => undefined)
          if (await el.evaluate((n) => ((n as HTMLInputElement).files?.length ?? 0) > 0).catch(() => false)) {
            resumeAttached = file
            filled.push('Resume')
            continue
          }
        }
        if (f.required && f.empty) unresolved.push(question(f) || 'File upload')
        continue
      }
      if (!f.empty) continue
      // Consent and declaration checkboxes are never ticked for you.
      if (f.type === 'checkbox') {
        if (f.required) unresolved.push(question(f) || 'Checkbox')
        continue
      }
      const saved = savedAnswer(f.descriptor, input.answers)
      if (f.type === 'radio') {
        const i = saved ? f.options.findIndex((o) => o.toLowerCase() === saved.toLowerCase()) : -1
        const radio = frame.locator(`input[type="radio"][name="${f.name.replace(/"/g, '\\"')}"]`).nth(i)
        if (i >= 0 && (await radio.check({ timeout: 3000 }).then(() => true).catch(() => false))) filled.push(question(f))
        else if (f.required) unresolved.push(question(f))
        continue
      }
      const key = fieldFor(f.descriptor)
      const value = saved || (key ? input.values[key] : '') || ''
      if (value && f.combobox) {
        if (await chooseComboOption(frame, el, value)) {
          filled.push(key ?? question(f))
          continue
        }
      } else if (value && f.type === 'select') {
        const option = f.options.find((o) => o.toLowerCase() === value.toLowerCase())
        if (option && (await el.selectOption({ label: option }).then(() => true).catch(() => false))) {
          filled.push(key ?? question(f))
          continue
        }
      } else if (value && (await el.fill(value).then(() => true).catch(() => false))) {
        filled.push(key ?? question(f))
        continue
      }
      if (f.required) unresolved.push(question(f) || `${f.type} field`)
    }
  }
  return { filled, unresolved, resumeAttached, captcha: await hasCaptcha(page), signIn: await anyFrame(page, SIGN_IN_SCRIPT) }
}

export function applicantValues(a: Settings['applicant']): Record<FieldKey, string> {
  return { ...a, fullName: `${a.firstName} ${a.lastName}`.trim() }
}

/** Answers that must never be given without you: used by auto-apply only if you allowed them. */
const SENSITIVE: FieldKey[] = ['noticePeriod', 'currentCtc', 'expectedCtc', 'currentCompany']

/** The values auto-apply may put on a form by itself. */
export function autoApplyValues(s: Settings): Record<FieldKey, string> {
  const values = applicantValues(s.applicant)
  if (!s.autoApply.applicantDetailsApproved) for (const k of SENSITIVE) values[k] = ''
  return values
}

export interface AutofillResult {
  url: string
  filled: string[]
  /** Required fields still empty: custom questions for you to answer. */
  needsAttention: number
  questions: string[]
  resumeAttached: boolean
  resumeKind: 'tailored' | 'original'
}

/**
 * "Open form & autofill": opens the form in Chrome, fills your details and
 * attaches the resume you get from `resumeForAutofill` (the verified tailored
 * one, or your original only if you chose it). It never presses Submit: you
 * answer the custom questions and submit, and the application is marked
 * applied when the confirmation page appears.
 */
export async function autofillApplication(
  app: Application,
  resume: { files: string[]; kind: 'tailored' | 'original'; resumeId: string | null },
  open: (url: string) => Promise<FormSession> = openForm
): Promise<AutofillResult> {
  const rec = jobs.get(app.jobId)
  if (!rec) throw new Error('Job not found')
  const s = getSettings()
  const url = applicationUrl(rec.job)
  if (resume.resumeId && app.resumeId !== resume.resumeId) applications.update(app.id, { resumeId: resume.resumeId, updatedAt: Date.now() })
  const session = await open(url)
  const report = await session.fill({ values: applicantValues(s.applicant), resumeFiles: resume.files, answers: s.autoApply.answers })

  logEvent(
    'autofill',
    `Opened ${rec.job.company} application: filled ${report.filled.length} field(s), attached the ${resume.kind} resume, ${report.unresolved.length} question(s) for you to answer`,
    { applicationId: app.id }
  )
  session.watchConfirmation((shot) => {
    markApplied(app.id, 'Submission confirmed on the application page')
    // Keep a screenshot of the confirmation as proof of applying.
    if (shot) addAttachment(app.id, { name: 'confirmation.png', data: shot, kind: 'confirmation' })
  })
  return { url, filled: report.filled, needsAttention: report.unresolved.length, questions: report.unresolved, resumeAttached: Boolean(report.resumeAttached), resumeKind: resume.kind }
}

/** An application form opened in Chrome (autofill and the auto-apply worker). */
export interface FormSession {
  url(): string
  /** Page title and visible text. */
  text(): Promise<string>
  fill(input: FillInput): Promise<FillReport>
  captcha(): Promise<boolean>
  /** Clicks the final submit button; false if there is none. */
  submit(selector: string): Promise<boolean>
  screenshot(): Promise<Buffer | null>
  /** Calls back once if a confirmation page appears within the hour (you submitting by hand). */
  watchConfirmation(onConfirmed: (screenshot: Buffer | null) => void): void
  close(): Promise<void>
}

export async function openForm(url: string): Promise<FormSession> {
  const ctx = await browser()
  const page = await ctx.newPage()
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 })
  await page.waitForTimeout(2500)
  return {
    url: () => page.url(),
    text: async () => `${await page.title().catch(() => '')}\n${await page.locator('body').innerText({ timeout: 5000 }).catch(() => '')}`,
    fill: (input) => fillForm(page, input),
    captcha: () => hasCaptcha(page),
    submit: async (selector) => {
      const button = page.locator(selector).first()
      if (!(await button.isVisible().catch(() => false))) return false
      await button.click({ timeout: 10_000 })
      return true
    },
    // Full page if possible, else what is visible.
    screenshot: () => page.screenshot({ fullPage: true }).catch(() => page.screenshot().catch(() => null)),
    watchConfirmation: (onConfirmed) => {
      const deadline = Date.now() + 60 * 60_000
      const timer = setInterval(async () => {
        if (page.isClosed() || Date.now() > deadline) return clearInterval(timer)
        const text = await page.locator('body').innerText({ timeout: 2000 }).catch(() => '')
        if (!CONFIRMATION_TEXT.test(text)) return
        clearInterval(timer)
        onConfirmed(await page.screenshot({ fullPage: true }).catch(() => null))
      }, 3000)
    },
    close: () => page.close().catch(() => undefined)
  }
}

export function markApplied(applicationId: string, detail: string): Application {
  const app = applications.get(applicationId)
  if (!app) throw new Error('Application not found')
  const now = Date.now()
  const updated = applications.put({ ...app, status: 'applied', appliedAt: app.appliedAt ?? now, updatedAt: now })
  const rec = jobs.get(app.jobId)
  if (rec) jobs.put({ ...rec, status: 'applied' })
  logEvent('applied', detail, { applicationId })
  return updated
}

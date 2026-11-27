import { existsSync } from 'node:fs'
import { aiAvailable, aiJson } from './ai.ts'
import { applications, contacts, emails, getSettings, jobs, kvGet, kvSet, logEvent, newId, NotFoundError, replies, resumes } from './db.ts'
import { loadResume, resumeFileName } from './finder.ts'
import { fetchReplies, mailConfigured, sendMail } from './mailer.ts'
import type { Application, ApplicationStatus, Contact, Email, JobRecord, MasterResume, ReplyCategory } from './types.ts'

const DAY = 86_400_000

function greeting(contact: Contact): string {
  const first = contact.name?.split(/\s+/)[0]
  return first ? `Hi ${first},` : 'Hello,'
}

function senderName(): string {
  const s = getSettings()
  return s.email.fromName || `${s.applicant.firstName} ${s.applicant.lastName}`.trim() || loadResume()?.profile.name || ''
}

function signature(): string {
  const s = getSettings()
  return s.email.signature || [senderName(), s.applicant.phone, s.applicant.linkedin].filter(Boolean).join('\n')
}

const DRAFT_SYSTEM = `You write a short, personal email from a job seeker to a recruiter or hiring contact about one specific job.
- 90-150 words, plain text, no markdown, no emojis, no flattery or clichés ("I hope this finds you well", "I am writing to express").
- Mention the exact job title and company, and 2-3 specific strengths that match the job, using only facts from the resume (keep numbers exact).
- Say the tailored resume is attached and ask for a short conversation or the right next step.
- Never claim skills or experience the resume does not show.
- Do not include a signature; it is added separately.
Return the subject line (under 70 characters, includes the job title) and the body starting with the greeting.`

export async function draftOutreach(app: Application, contact: Contact, master: MasterResume | null): Promise<Email> {
  const rec = jobs.get(app.jobId)
  if (!rec) throw new NotFoundError('job not found')
  const job = rec.job
  let subject = `Application: ${job.title} at ${job.company}`
  let body: string
  if (aiAvailable() && master) {
    const out = await aiJson<{ subject: string; body: string }>({
      system: DRAFT_SYSTEM,
      user:
        `<recipient name="${contact.name ?? ''}" title="${contact.title ?? ''}" />\n` +
        `<job title="${job.title}" company="${job.company}">\n${job.description.slice(0, 6000)}\n</job>\n` +
        `<matched_skills>${rec.analysis?.matched.join(', ') ?? job.matchedSkills.join(', ')}</matched_skills>\n` +
        `<resume_json>\n${JSON.stringify(master)}\n</resume_json>`,
      schema: {
        type: 'object',
        properties: { subject: { type: 'string' }, body: { type: 'string' } },
        required: ['subject', 'body'],
        additionalProperties: false
      },
      effort: 'low'
    })
    subject = out.subject
    body = out.body.trim()
  } else {
    const skills = (rec.analysis?.matched ?? job.matchedSkills).slice(0, 4).join(', ')
    body =
      `${greeting(contact)}\n\nI'm applying for the ${job.title} role at ${job.company}` +
      `${skills ? ` and wanted to reach out directly: my background in ${skills} lines up closely with what the team is looking for` : ''}.\n\n` +
      `I've attached my resume. Would you be open to a short conversation, or could you point me to the right person for this role?\n\nThank you for your time.`
  }
  const email: Email = {
    id: newId(),
    applicationId: app.id,
    contactId: contact.id,
    kind: 'outreach',
    followupNumber: 0,
    subject,
    body: `${body}\n\n${signature()}`.trim(),
    status: getSettings().automation.outreach === 'auto' ? 'approved' : 'draft',
    createdAt: Date.now(),
    sentAt: null,
    messageId: null,
    inReplyTo: null,
    error: null,
    attachResumeId: app.resumeId
  }
  emails.put(email)
  logEvent('email_drafted', `Outreach to ${contact.email}${email.status === 'draft' ? ' waiting for approval' : ' approved automatically'}`, { applicationId: app.id })
  return email
}

export function draftFollowup(app: Application, previous: Email, number: number, job: JobRecord): Email {
  const contact = contacts.get(previous.contactId)
  const body =
    number === 1
      ? `${contact ? greeting(contact) : 'Hello,'}\n\nI wanted to follow up on my note about the ${job.job.title} role at ${job.job.company}. I'm still very interested and happy to share anything else that would help.\n\nThanks again.`
      : `${contact ? greeting(contact) : 'Hello,'}\n\nA last quick follow-up on the ${job.job.title} role. If the position has been filled or someone else handles it, I'd appreciate a pointer. Thank you.`
  const email: Email = {
    id: newId(),
    applicationId: app.id,
    contactId: previous.contactId,
    kind: 'followup',
    followupNumber: number,
    subject: previous.subject.startsWith('Re:') ? previous.subject : `Re: ${previous.subject}`,
    body: `${body}\n\n${signature()}`,
    status: getSettings().automation.followups === 'auto' ? 'approved' : 'draft',
    createdAt: Date.now(),
    sentAt: null,
    messageId: null,
    inReplyTo: previous.messageId,
    error: null,
    attachResumeId: null
  }
  emails.put(email)
  logEvent('email_drafted', `Follow-up #${number} to ${contact?.email ?? 'contact'}${email.status === 'draft' ? ' waiting for approval' : ' approved automatically'}`, { applicationId: app.id })
  return email
}

/**
 * The resume an email carries: outreach emails attach the application's
 * tailored resume, or your uploaded resume if there is none. Follow-ups
 * reply in the same thread and attach nothing.
 */
export function emailAttachment(email: Email): { filename: string; path: string } | null {
  if (email.kind !== 'outreach') return null
  // The application may have been tailored after the draft was written.
  const resumeId = applications.get(email.applicationId)?.resumeId ?? email.attachResumeId
  const tailored = resumeId ? resumes.get(resumeId) : null
  const file = [tailored?.files.pdf, tailored?.files.docx].find((f): f is string => Boolean(f && existsSync(f)))
  if (file) return { filename: resumeFileName(file), path: file }
  const original = loadResume()
  if (original?.file && existsSync(original.file)) return { filename: resumeFileName(original.file), path: original.file }
  return null
}

function sentToday(): number {
  const since = Date.now() - DAY
  return emails.list({ status: 'sent' }).filter((e) => (e.sentAt ?? 0) >= since).length
}

/** Sends one approved email now. */
export async function sendEmail(id: string): Promise<Email> {
  const email = emails.get(id)
  if (!email) throw new NotFoundError('email not found')
  if (email.status !== 'approved') throw new Error('Only approved emails can be sent.')
  if (!mailConfigured()) throw new Error('Set SMTP_USER and SMTP_PASS in .env to send email.')
  if (sentToday() >= getSettings().automation.dailyEmailLimit) throw new Error('Daily email limit reached. It resets in 24 hours.')
  const contact = contacts.get(email.contactId)
  if (!contact) throw new NotFoundError('contact not found')
  // A reply already arrived for this application: never follow up after it.
  if (email.kind === 'followup' && replies.list({ jobId: email.applicationId }).length > 0) {
    emails.put({ ...email, status: 'cancelled', error: 'Recruiter already replied' })
    throw new Error('The recruiter already replied, so the follow-up was cancelled.')
  }
  const name = senderName()
  if (!name) throw new Error('Add your name in Settings → Application details so the email is signed.')
  // Drafts written before your details were set get the signature added now.
  const text = email.body.includes(name) ? email.body : `${email.body.trimEnd()}\n\n${signature()}`
  const attachment = emailAttachment(email)
  // The message says a resume is attached, so never send it without one.
  if (email.kind === 'outreach' && !attachment) throw new Error('No resume to attach. Upload your resume again on the Overview page.')
  try {
    const messageId = await sendMail({
      to: contact.email,
      subject: email.subject,
      text,
      fromName: getSettings().email.fromName,
      inReplyTo: email.inReplyTo,
      attachment
    })
    logEvent('email_sent', `${email.kind === 'outreach' ? 'Outreach' : `Follow-up #${email.followupNumber}`} sent to ${contact.email}`, { applicationId: email.applicationId })
    return emails.put({ ...email, status: 'sent', sentAt: Date.now(), messageId, error: null })
  } catch (err) {
    logEvent('email_failed', `Could not send to ${contact.email}: ${(err as Error).message}`, { applicationId: email.applicationId })
    return emails.put({ ...email, status: 'failed', error: (err as Error).message })
  }
}

/** Creates follow-up drafts that are due: no reply N days after the outreach email. */
export function scheduleFollowups(now = Date.now()): number {
  const days = getSettings().automation.followupDays
  let created = 0
  for (const app of applications.list({ status: ['applied', 'approved'] })) {
    const thread = emails.list({ jobId: app.id })
    const outreach = thread.find((e) => e.kind === 'outreach' && e.status === 'sent')
    if (!outreach?.sentAt || replies.list({ jobId: app.id }).length > 0) continue
    const job = jobs.get(app.jobId)
    if (!job) continue
    days.forEach((d, i) => {
      const n = i + 1
      if (now < outreach.sentAt! + d * DAY) return
      if (thread.some((e) => e.kind === 'followup' && e.followupNumber === n)) return
      // Thread under the latest sent message.
      const previous = thread.filter((e) => e.status === 'sent').sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0))[0] ?? outreach
      draftFollowup(app, previous, n, job)
      created++
    })
  }
  return created
}

const INTERVIEW = /interview|schedule a (call|chat|time)|availability|next round|calendly|meet with|phone screen|assessment/i
const REJECTION = /unfortunately|not (be )?(moving|proceed)|other candidates|decided to|regret|no longer (open|available)|position has been filled/i
const AUTO = /out of (the )?office|automatic reply|auto-?reply|on leave|vacation/i

export function classifyHeuristic(subject: string, text: string): ReplyCategory {
  const all = `${subject}\n${text}`
  if (AUTO.test(all)) return 'auto_reply'
  if (REJECTION.test(all)) return 'rejection'
  if (INTERVIEW.test(all)) return 'interview'
  if (/\?/.test(text)) return 'info_request'
  return 'other'
}

async function classify(subject: string, text: string): Promise<ReplyCategory> {
  if (!aiAvailable()) return classifyHeuristic(subject, text)
  const out = await aiJson<{ category: ReplyCategory }>({
    system:
      'Classify a recruiter\'s reply to a job seeker. interview = invites to an interview, call, or assessment; rejection = declines; positive = interested but no interview yet; info_request = asks for information; auto_reply = out-of-office or automatic; other = anything else.',
    user: `Subject: ${subject}\n\n${text}`,
    schema: {
      type: 'object',
      properties: { category: { type: 'string', enum: ['interview', 'rejection', 'positive', 'info_request', 'auto_reply', 'other'] } },
      required: ['category'],
      additionalProperties: false
    },
    effort: 'low'
  })
  return out.category
}

const STATUS_FOR: Partial<Record<ReplyCategory, ApplicationStatus>> = { interview: 'interview', rejection: 'rejected' }

/** Reads new replies from contacted recruiters and updates application status. */
export async function checkReplies(): Promise<number> {
  if (!mailConfigured()) return 0
  const sent = emails.list({ status: 'sent' })
  if (sent.length === 0) return 0
  const byAddress = new Map<string, Email[]>()
  for (const e of sent) {
    const c = contacts.get(e.contactId)
    if (c) byAddress.set(c.email, [...(byAddress.get(c.email) ?? []), e])
  }
  const since = new Date(kvGet<number>('lastReplyCheck', Date.now() - 30 * DAY) - DAY)
  const incoming = await fetchReplies([...byAddress.keys()], since)
  const known = new Set(replies.list().map((r) => `${r.from}|${r.receivedAt}`))
  let added = 0
  for (const m of incoming) {
    if (known.has(`${m.from}|${m.date}`)) continue
    const thread = byAddress.get(m.from) ?? []
    const email = thread.find((e) => e.messageId && e.messageId === m.inReplyTo) ?? thread.sort((a, b) => (b.sentAt ?? 0) - (a.sentAt ?? 0))[0]
    if (!email) continue
    const category = await classify(m.subject, m.text)
    replies.put({ id: newId(), applicationId: email.applicationId, emailId: email.id, from: m.from, subject: m.subject, snippet: m.text.slice(0, 600), receivedAt: m.date, category })
    // Stop pending follow-ups once someone answers.
    for (const e of emails.list({ jobId: email.applicationId, status: ['draft', 'approved'] })) {
      if (e.kind === 'followup') emails.put({ ...e, status: 'cancelled', error: 'Recruiter replied' })
    }
    const next = STATUS_FOR[category]
    if (next) {
      const app = applications.get(email.applicationId)
      if (app) applications.put({ ...app, status: next, updatedAt: Date.now() })
    }
    logEvent('reply', `${category.replace('_', ' ')} reply from ${m.from}: ${m.subject}`, { applicationId: email.applicationId })
    added++
  }
  kvSet('lastReplyCheck', Date.now())
  return added
}

import { ImapFlow } from 'imapflow'
import nodemailer from 'nodemailer'

/**
 * Sends through your own mailbox (SMTP) and reads replies from it (IMAP).
 * Defaults are Gmail's; with Gmail, use an App Password
 * (Google Account → Security → 2-Step Verification → App passwords).
 */
export function mailConfigured(): boolean {
  return Boolean(process.env.SMTP_USER && process.env.SMTP_PASS)
}

const user = (): string => process.env.SMTP_USER ?? ''

export interface OutgoingMail {
  to: string
  subject: string
  text: string
  fromName: string
  inReplyTo: string | null
  attachment: { filename: string; path: string } | null
}

export async function sendMail(mail: OutgoingMail): Promise<string> {
  const port = Number(process.env.SMTP_PORT ?? 465)
  const transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST ?? 'smtp.gmail.com',
    port,
    secure: port === 465,
    auth: { user: user(), pass: process.env.SMTP_PASS }
  })
  const info = await transport.sendMail({
    from: mail.fromName ? `"${mail.fromName.replace(/"/g, '')}" <${user()}>` : user(),
    to: mail.to,
    subject: mail.subject,
    text: mail.text,
    ...(mail.inReplyTo ? { inReplyTo: mail.inReplyTo, references: mail.inReplyTo } : {}),
    ...(mail.attachment ? { attachments: [mail.attachment] } : {})
  })
  return info.messageId
}

export interface IncomingMail {
  from: string
  subject: string
  inReplyTo: string | null
  date: number
  text: string
}

/** Inbox messages since `since` from any of the given addresses. */
export async function fetchReplies(fromAddresses: string[], since: Date): Promise<IncomingMail[]> {
  if (fromAddresses.length === 0) return []
  const client = new ImapFlow({
    host: process.env.IMAP_HOST ?? 'imap.gmail.com',
    port: Number(process.env.IMAP_PORT ?? 993),
    secure: true,
    auth: { user: user(), pass: process.env.SMTP_PASS ?? '' },
    logger: false
  })
  await client.connect()
  const out: IncomingMail[] = []
  const wanted = new Set(fromAddresses.map((a) => a.toLowerCase()))
  const lock = await client.getMailboxLock('INBOX')
  try {
    for await (const msg of client.fetch({ since }, { envelope: true, source: { maxLength: 20_000 } })) {
      const from = msg.envelope?.from?.[0]?.address?.toLowerCase() ?? ''
      if (!wanted.has(from)) continue
      out.push({
        from,
        subject: msg.envelope?.subject ?? '',
        inReplyTo: msg.envelope?.inReplyTo ?? null,
        date: msg.envelope?.date ? new Date(msg.envelope.date).getTime() : Date.now(),
        text: bodyText(msg.source?.toString('utf8') ?? '')
      })
    }
  } finally {
    lock.release()
    await client.logout()
  }
  return out
}

/** Rough plain text of a raw message: drops headers, MIME markers and quoted history. */
export function bodyText(raw: string): string {
  const body = raw.split(/\r?\n\r?\n/).slice(1).join('\n')
  return body
    .split(/\r?\n/)
    .filter((l) => !/^(--|content-|mime-|>)/i.test(l.trim()))
    .join('\n')
    .split(/\nOn .+wrote:/)[0]
    .replace(/<[^>]+>/g, ' ')
    .replace(/=\r?\n/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 1500)
}

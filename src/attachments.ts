import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { applications, DATA_DIR, logEvent, newId, NotFoundError } from './db.ts'
import type { Attachment } from './types.ts'

const ALLOWED: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf'
}

/** Stores proof of an application (a screenshot or PDF) under data/attachments/<application>/. */
export function addAttachment(applicationId: string, input: { name: string; data: Buffer; kind: Attachment['kind'] }): Attachment {
  const app = applications.get(applicationId)
  if (!app) throw new NotFoundError('application not found')
  const ext = extname(input.name).toLowerCase()
  const mime = ALLOWED[ext]
  if (!mime) throw new Error('Upload a screenshot (PNG, JPG, WEBP, GIF) or a PDF.')
  const id = newId()
  const dir = join(DATA_DIR, 'attachments', applicationId)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${id}${ext}`)
  writeFileSync(file, input.data)
  const attachment: Attachment = { id, name: input.name.slice(0, 120), file, mime, kind: input.kind, addedAt: Date.now() }
  applications.put({ ...app, attachments: [...(app.attachments ?? []), attachment], updatedAt: Date.now() })
  logEvent('proof', input.kind === 'confirmation' ? 'Saved a screenshot of the confirmation page' : `Added proof: ${attachment.name}`, { applicationId })
  return attachment
}

export function getAttachment(applicationId: string, attachmentId: string): Attachment {
  const found = applications.get(applicationId)?.attachments?.find((a) => a.id === attachmentId)
  if (!found) throw new NotFoundError('attachment not found')
  return found
}

export function deleteAttachment(applicationId: string, attachmentId: string): void {
  const app = applications.get(applicationId)
  const found = app?.attachments?.find((a) => a.id === attachmentId)
  if (!app || !found) throw new NotFoundError('attachment not found')
  rmSync(found.file, { force: true })
  applications.put({ ...app, attachments: app.attachments!.filter((a) => a.id !== attachmentId), updatedAt: Date.now() })
}

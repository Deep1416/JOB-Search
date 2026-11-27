import { AlignmentType, BorderStyle, Document, Packer, Paragraph, TextRun } from 'docx'
import { chromium } from 'playwright-core'
import type { MasterResume } from './types.ts'

/**
 * ATS-friendly layout: one column, standard section names, real text
 * (no tables, columns, icons or images), common fonts.
 */
const FONT = 'Calibri'

function heading(text: string): Paragraph {
  return new Paragraph({
    spacing: { before: 160, after: 60 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: '999999', space: 1 } },
    children: [new TextRun({ text: text.toUpperCase(), bold: true, size: 22, font: FONT })]
  })
}

const line = (runs: TextRun[], after = 20): Paragraph => new Paragraph({ spacing: { after }, children: runs })
const run = (text: string, opts: { bold?: boolean; italics?: boolean; size?: number } = {}): TextRun =>
  new TextRun({ text, font: FONT, size: opts.size ?? 20, bold: opts.bold, italics: opts.italics })
const bullet = (text: string): Paragraph => new Paragraph({ bullet: { level: 0 }, spacing: { after: 20 }, children: [run(text)] })

export async function renderDocx(r: MasterResume): Promise<Buffer> {
  const c = r.contact
  const children: Paragraph[] = [
    new Paragraph({ alignment: AlignmentType.CENTER, children: [run(c.name, { bold: true, size: 32 })] }),
    ...(r.headline ? [new Paragraph({ alignment: AlignmentType.CENTER, children: [run(r.headline, { size: 21 })] })] : []),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 80 },
      children: [run([c.location, c.phone, c.email, ...c.links].filter(Boolean).join('  |  '), { size: 19 })]
    })
  ]
  if (r.summary) children.push(heading('Professional Summary'), line([run(r.summary)], 40))
  if (r.skills.length) {
    children.push(heading('Technical Skills'))
    for (const s of r.skills) children.push(line([run(`${s.category}: `, { bold: true }), run(s.items.join(', '))]))
  }
  if (r.experience.length) {
    children.push(heading('Professional Experience'))
    for (const e of r.experience) {
      children.push(
        line([run(e.title, { bold: true }), run(`  —  ${e.company}${e.location ? `, ${e.location}` : ''}`), run(`  |  ${e.start} – ${e.end}`, { italics: true })], 20),
        ...e.bullets.map(bullet)
      )
    }
  }
  if (r.projects.length) {
    children.push(heading('Projects'))
    for (const p of r.projects) children.push(line([run(p.name, { bold: true }), run(p.tech ? `  |  ${p.tech}` : '', { italics: true })]), ...p.bullets.map(bullet))
  }
  if (r.education.length) {
    children.push(heading('Education'))
    for (const e of r.education) children.push(line([run(e.degree, { bold: true }), run(`  —  ${e.institution}${e.dates ? `  |  ${e.dates}` : ''}${e.details ? `  |  ${e.details}` : ''}`)]))
  }
  if (r.achievements.length) children.push(heading('Achievements'), ...r.achievements.map(bullet))

  const doc = new Document({
    sections: [{ properties: { page: { margin: { top: 640, bottom: 640, left: 720, right: 720 } } }, children }]
  })
  return Packer.toBuffer(doc)
}

const esc = (s: string): string => s.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch] as string)

export function renderHtml(r: MasterResume): string {
  const c = r.contact
  const section = (title: string, body: string): string => (body ? `<h2>${title}</h2>${body}` : '')
  const list = (items: string[]): string => (items.length ? `<ul>${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '')
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(c.name)}</title><style>
    body{font-family:Calibri,Arial,sans-serif;font-size:10.5pt;color:#111;margin:0;line-height:1.3}
    h1{font-size:18pt;text-align:center;margin:0}.center{text-align:center}.contact{font-size:9.5pt;margin:2px 0 6px}
    h2{font-size:11pt;text-transform:uppercase;border-bottom:1px solid #999;margin:10px 0 4px;padding-bottom:1px}
    ul{margin:2px 0 6px 18px;padding:0}li{margin:1px 0}p{margin:2px 0}.role{margin-top:5px}
  </style></head><body>
  <h1>${esc(c.name)}</h1>${r.headline ? `<p class="center">${esc(r.headline)}</p>` : ''}
  <p class="center contact">${esc([c.location, c.phone, c.email, ...c.links].filter(Boolean).join('  |  '))}</p>
  ${section('Professional Summary', r.summary ? `<p>${esc(r.summary)}</p>` : '')}
  ${section('Technical Skills', r.skills.map((s) => `<p><b>${esc(s.category)}:</b> ${esc(s.items.join(', '))}</p>`).join(''))}
  ${section('Professional Experience', r.experience.map((e) => `<p class="role"><b>${esc(e.title)}</b> — ${esc(e.company)}${e.location ? `, ${esc(e.location)}` : ''} | <i>${esc(e.start)} – ${esc(e.end)}</i></p>${list(e.bullets)}`).join(''))}
  ${section('Projects', r.projects.map((p) => `<p class="role"><b>${esc(p.name)}</b>${p.tech ? ` | <i>${esc(p.tech)}</i>` : ''}</p>${list(p.bullets)}`).join(''))}
  ${section('Education', r.education.map((e) => `<p><b>${esc(e.degree)}</b> — ${esc(e.institution)}${e.dates ? ` | ${esc(e.dates)}` : ''}${e.details ? ` | ${esc(e.details)}` : ''}</p>`).join(''))}
  ${section('Achievements', list(r.achievements))}
  </body></html>`
}

/** Prints HTML to PDF with the locally installed Chrome. */
export async function renderPdf(html: string): Promise<Buffer> {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    await page.setContent(html, { waitUntil: 'load' })
    return await page.pdf({ format: 'A4', margin: { top: '12mm', bottom: '12mm', left: '14mm', right: '14mm' }, printBackground: true })
  } finally {
    await browser.close()
  }
}

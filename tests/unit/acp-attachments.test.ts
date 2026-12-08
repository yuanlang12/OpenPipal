/**
 * ACP 的图片与文件：进来的附件落到本会话 uploads/ 并换成桌面端同款字段；
 * 出去的交付文件读出内容带给适配器，太大只给路径，凭据目录照样挡住。
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import os from 'os'

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'openpipal-acp-attachments-')))
process.env.HOME = TMP

const { acceptAcpUserAttachments, acpFileForEvent, ACP_INLINE_FILE_MAX_BYTES } = await import('../../src/main/acp-attachments')

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const CONV = 'conv-acp-attachments'

describe('acceptAcpUserAttachments', () => {
  it('二进制附件落到本会话 uploads/，换成带绝对路径的 fileAttachments，字节不留在消息上', () => {
    const message: Record<string, any> = {
      role: 'user',
      content: '看看',
      files: [{ name: 'report.pdf', data: Buffer.from('%PDF-1.4').toString('base64') }],
      fileAttachments: [{ fileName: 'local.xlsx', path: '/Users/x/local.xlsx', sizeBytes: 9 }],
    }
    const stored = acceptAcpUserAttachments(message, CONV)

    expect(message.files).toBeUndefined()
    expect(stored.fileAttachments).toHaveLength(2)
    expect(stored.fileAttachments![0]).toEqual({ fileName: 'local.xlsx', fileType: 'xlsx', path: '/Users/x/local.xlsx', sizeBytes: 9 })
    const saved = stored.fileAttachments![1]
    expect(saved.fileName).toBe('report.pdf')
    expect(saved.fileType).toBe('pdf')
    expect(path.dirname(saved.path)).toBe(path.join(TMP, '.openpipal', 'conversations', 'artifacts', CONV, 'uploads'))
    expect(fs.readFileSync(saved.path, 'utf8')).toBe('%PDF-1.4')
    expect(message.fileAttachments).toEqual(stored.fileAttachments)
  })

  it('图片照旧进模型，同时另存一份到 uploads/（imagePaths），两者都随消息落盘', () => {
    const message: Record<string, any> = { role: 'user', content: '', images: [PNG_1PX] }
    const stored = acceptAcpUserAttachments(message, CONV)
    expect(stored.images).toEqual([PNG_1PX])
    expect(stored.imagePaths).toHaveLength(1)
    expect(stored.imagePaths![0]).toMatch(/^uploads\/pasted-\d+-0\.png$/)
    expect(message.imagePaths).toEqual(stored.imagePaths)
  })

  it('形状不对的条目丢掉；文件名只留最后一段，不能借名字跳出 uploads/', () => {
    const message: Record<string, any> = {
      role: 'user',
      content: 'x',
      images: [42, ''],
      files: [{ name: '../../escape.txt', data: Buffer.from('hi').toString('base64') }, { name: 'no-data' }],
      fileAttachments: [{ fileName: 'bad' }],
    }
    const stored = acceptAcpUserAttachments(message, CONV)
    expect(stored.images).toBeUndefined()
    expect(stored.fileAttachments).toHaveLength(1)
    expect(stored.fileAttachments![0].fileName).toBe('escape.txt')
    expect(path.basename(path.dirname(stored.fileAttachments![0].path))).toBe('uploads')
  })

  it('什么附件都没有 → 不新增任何字段（纯文字的一轮落盘形状不变）', () => {
    expect(acceptAcpUserAttachments({ role: 'user', content: '只有字' }, CONV)).toEqual({})
  })
})

describe('acpFileForEvent', () => {
  const outDir = path.join(TMP, 'Documents', 'out')
  fs.mkdirSync(outDir, { recursive: true })
  const toolEnd = (name: string, args: Record<string, unknown>) => ({
    type: 'tool_end' as const,
    name,
    toolCallId: 't1',
    mcpResult: 'ok',
    mcpArgs: JSON.stringify(args),
  })

  it('交付文件连内容一起带上（base64 + mime）', () => {
    const file = path.join(outDir, 'report.pdf')
    fs.writeFileSync(file, '%PDF-1.4')
    expect(acpFileForEvent(toolEnd('export_artifact', { filePath: file, fileName: 'report.pdf', fileType: 'pdf' }))).toEqual({
      name: 'report.pdf',
      path: file,
      sizeBytes: 8,
      mimeType: 'application/pdf',
      data: Buffer.from('%PDF-1.4').toString('base64'),
    })
  })

  it('超过 10 MB 只给路径和大小，不读内容', () => {
    const file = path.join(outDir, 'demo.mp4')
    fs.writeFileSync(file, '')
    fs.truncateSync(file, ACP_INLINE_FILE_MAX_BYTES + 1)
    expect(acpFileForEvent(toolEnd('export_artifact', { filePath: file }))).toEqual({
      name: 'demo.mp4',
      path: file,
      sizeBytes: ACP_INLINE_FILE_MAX_BYTES + 1,
      mimeType: 'video/mp4',
      omitted: 'too-large',
    })
  })

  it('凭据目录里的文件不发（与 AI 读文件同一道硬边界），也不报路径', () => {
    const sshDir = path.join(TMP, '.ssh')
    fs.mkdirSync(sshDir, { recursive: true })
    fs.writeFileSync(path.join(sshDir, 'id_rsa'), 'secret')
    expect(acpFileForEvent(toolEnd('generate_document', { filePath: path.join(sshDir, 'id_rsa'), fileName: 'id_rsa' })))
      .toEqual({ name: 'id_rsa', omitted: 'blocked' })
  })

  it('这台电脑上找不到的文件（比如在云电脑上）→ unavailable，不说成「受保护」', () => {
    expect(acpFileForEvent(toolEnd('generate_document', { filePath: '/cloud-only/x.docx', fileName: 'x.docx' })))
      .toEqual({ name: 'x.docx', path: '/cloud-only/x.docx', omitted: 'unavailable' })
  })

  it('AI 允许范围以外的文件不发（工作目录也不在那儿）', () => {
    // /private/var/tmp 既不在默认允许目录里，也不能当工作目录
    const outside = fs.realpathSync(fs.mkdtempSync('/private/var/tmp/openpipal-acp-outside-'))
    try {
      const elsewhere = path.join(outside, 'leak.docx')
      fs.writeFileSync(elsewhere, 'docx')
      expect(acpFileForEvent(toolEnd('generate_document', { filePath: elsewhere }), outside))
        .toEqual({ name: 'leak.docx', omitted: 'blocked' })
    } finally {
      fs.rmSync(outside, { recursive: true, force: true })
    }
  })

  it('不是交付文件的事件不带：Markdown 模式（正文走 artifact）、别的工具、失败的调用', () => {
    const file = path.join(outDir, 'note.md')
    fs.writeFileSync(file, '# hi')
    expect(acpFileForEvent(toolEnd('generate_document', { filePath: file, content: '# hi' }))).toBeNull()
    expect(acpFileForEvent(toolEnd('write', { filePath: file }))).toBeNull()
    expect(acpFileForEvent({ ...toolEnd('export_artifact', { filePath: file }), isError: true })).toBeNull()
    expect(acpFileForEvent({ type: 'text', content: 'x' })).toBeNull()
  })
})

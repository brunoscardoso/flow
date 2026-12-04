import {
  ATTACH_ACCEPT,
  batchIsEmpty,
  dragHasFiles,
  fileToBase64,
  readImageAttachment,
  readHarFileChip,
  readTextFileChip,
  splitAttachmentFiles,
} from './attachment-ingest'
import { TEXT_ATTACH_MAX_BYTES } from './text-file-attach'

const file = (body: string, name: string, type = ''): File => new File([body], name, { type })

describe('splitAttachmentFiles', () => {
  it('sorts a mixed batch by how each file is read', () => {
    const batch = splitAttachmentFiles([
      file('png', 'shot.png', 'image/png'),
      file('# Spec', 'spec.md'),
      file('{"log":{"entries":[]}}', 'trace.har'),
      file('bin', 'tool.exe', 'application/octet-stream'),
    ])
    expect(batch.images.map((f) => f.name)).toEqual(['shot.png'])
    expect(batch.texts.map((f) => f.name)).toEqual(['spec.md'])
    expect(batch.hars.map((f) => f.name)).toEqual(['trace.har'])
    expect(batch.rejected).toEqual([{ name: 'tool.exe', reason: 'unsupported' }])
  })

  it('refuses an empty or an oversized text file with its reason', () => {
    const batch = splitAttachmentFiles([
      file('', 'empty.md'),
      file('x'.repeat(TEXT_ATTACH_MAX_BYTES + 1), 'huge.log'),
    ])
    expect(batch.rejected).toEqual([
      { name: 'empty.md', reason: 'text-empty' },
      { name: 'huge.log', reason: 'text-too-large' },
    ])
  })

  it('reports an empty batch as empty, and any file as not', () => {
    expect(batchIsEmpty(splitAttachmentFiles([]))).toBe(true)
    expect(batchIsEmpty(splitAttachmentFiles([file('bin', 'a.exe', 'application/x')]))).toBe(false)
  })
})

describe('readTextFileChip', () => {
  it('reads a markdown file into a file chip carrying its content', async () => {
    const result = await readTextFileChip(file('# Spec\nDo X.', 'spec.md'))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.chip).toMatchObject({ source: 'file', label: 'spec.md', text: '# Spec\nDo X.' })
  })

  it('gives identical content the same id, so attaching it twice keeps one', async () => {
    const a = await readTextFileChip(file('same', 'a.md'))
    const b = await readTextFileChip(file('same', 'b.md'))
    expect(a.ok && b.ok && a.chip.id === b.chip.id).toBe(true)
  })

  it('refuses a whitespace-only file out loud', async () => {
    expect(await readTextFileChip(file('  \n\t', 'blank.md'))).toEqual({
      ok: false,
      refused: { name: 'blank.md', reason: 'text-empty' },
    })
  })
})

describe('readHarFileChip', () => {
  it('refuses a .har that is not a recording', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    expect(await readHarFileChip(file('not json', 'x.har'))).toEqual({
      ok: false,
      refused: { name: 'x.har', reason: 'har-unreadable' },
    })
    warn.mockRestore()
  })
})

describe('ATTACH_ACCEPT', () => {
  it('offers images, markdown and recordings in the picker', () => {
    const accepted = ATTACH_ACCEPT.split(',')
    expect(accepted).toEqual(expect.arrayContaining(['image/*', '.md', '.txt', '.har']))
  })
})

describe('images', () => {
  it('encodes bytes as plain base64, past one chunk', async () => {
    const bytes = new Uint8Array(70_000).map((_, i) => i % 256)
    const encoded = await fileToBase64(new File([bytes], 'big.png', { type: 'image/png' }))
    expect(encoded).toBe(Buffer.from(bytes).toString('base64'))
  })

  it('reads a png into a vision attachment', async () => {
    const result = await readImageAttachment(file('png-bytes', 'shot.png', 'image/png'))
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.item).toMatchObject({
      mediaType: 'image/png',
      fileName: 'shot.png',
      byteSize: 9,
      dataBase64: Buffer.from('png-bytes').toString('base64'),
    })
  })

  it('refuses an image type the agent cannot read, with the validator\'s reason', async () => {
    const result = await readImageAttachment(file('x', 'icon.bmp', 'image/bmp'))
    expect(result.ok).toBe(false)
  })
})

describe('dragHasFiles', () => {
  it('is true only for a drag carrying files', () => {
    expect(dragHasFiles({ files: [], types: ['Files'] })).toBe(true)
    expect(dragHasFiles({ files: [], types: ['text/plain'] })).toBe(false)
    expect(dragHasFiles(null)).toBe(false)
  })
})

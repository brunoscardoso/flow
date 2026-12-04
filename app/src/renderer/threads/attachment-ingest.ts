/**
 * Reading attached files, for every message box that takes them.
 *
 * Two surfaces accept attachments: the composer of an open thread, and the
 * new-thread page, whose description IS the thread's first message. They used
 * to disagree. The composer took images, text files and `.har` recordings, by
 * picker, paste and drag. The new-thread page took four image types, by picker
 * only, so a spec could be handed to a thread only after the thread existed.
 *
 * The reading rules now live here, once (allowed-pattern #14): which files are
 * accepted, how each kind is read, and why one is refused. Each surface keeps
 * only what is its own — where the result is stored and how a refusal is shown.
 */
import { harSummaryText, readHar } from '../../shared/har-summary'
import type { MessageAttachmentInput } from '../../shared/ipc-contract'
import { contextChipId, type ContextChipRef } from './context-chips'
import { attachmentId, validateAttachment } from './image-attachment'
import { classifyAttachment, type AttachClass, type AttachRejectReason } from './text-file-attach'

/**
 * What the file picker offers: any image, the text extensions `classifyAttachment`
 * accepts, and `.har` by name (the OS reports a recording's type inconsistently,
 * so the extension is what makes it pickable at all).
 */
export const ATTACH_ACCEPT =
  'image/*,.md,.markdown,.txt,.log,.json,.jsonl,.yaml,.yml,.toml,.csv,.xml,.html,.css,.js,.mjs,.cjs,.ts,.tsx,.jsx,.py,.go,.rs,.rb,.java,.sh,.sql,.har'

/** A refused file and why — every reason has a sentence (`rejectReasonMessage`). */
export interface RejectedFile {
  name: string
  reason: AttachRejectReason
}

/** A batch of files sorted by how each one is read. */
export interface AttachmentBatch {
  images: File[]
  texts: File[]
  /** Network recordings — summarised on read, never pasted whole. */
  hars: File[]
  rejected: RejectedFile[]
}

/** Sort a batch by kind. Rejected files carry the reason a notice will voice. */
export function splitAttachmentFiles(files: readonly File[]): AttachmentBatch {
  const batch: AttachmentBatch = { images: [], texts: [], hars: [], rejected: [] }
  for (const file of files) {
    const cls: AttachClass = classifyAttachment(file.name, file.type, file.size)
    if (cls === 'image') batch.images.push(file)
    else if (cls === 'text') batch.texts.push(file)
    else if (cls === 'har') batch.hars.push(file)
    else batch.rejected.push({ name: file.name, reason: cls })
  }
  return batch
}

/**
 * The part of a paste's or a drop's `DataTransfer` read here — spelled out so
 * this module stays free of DOM types and unit-tests under node.
 */
export interface TransferLike {
  readonly files: ArrayLike<File>
  readonly types: ArrayLike<string>
}

/** `splitAttachmentFiles` over a paste's or a drop's files. */
export function attachmentFilesFromDataTransfer(data: TransferLike | null): AttachmentBatch {
  return splitAttachmentFiles(data ? Array.from(data.files) : [])
}

/** Whether a batch holds anything at all — paste and drop act only when it does. */
export function batchIsEmpty(batch: AttachmentBatch): boolean {
  return (
    batch.images.length === 0 &&
    batch.texts.length === 0 &&
    batch.hars.length === 0 &&
    batch.rejected.length === 0
  )
}

/** Whether a drag carries files (as opposed to text or a selection). */
export function dragHasFiles(data: TransferLike | null): boolean {
  return data != null && Array.from(data.types).includes('Files')
}

/** Bytes per `String.fromCharCode` call — under every engine's argument limit. */
const BASE64_CHUNK = 0x8000

/** Read a File's bytes as base64 (no `data:` prefix). */
export async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer())
  let binary = ''
  for (let at = 0; at < bytes.length; at += BASE64_CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(at, at + BASE64_CHUNK))
  }
  return btoa(binary)
}

export type ImageReadResult =
  | { ok: true; item: MessageAttachmentInput }
  | { ok: false; reason: string }

/** Read an image into a vision attachment, after the same validation every surface uses. */
export async function readImageAttachment(file: File): Promise<ImageReadResult> {
  const validation = validateAttachment({ mediaType: file.type, byteSize: file.size })
  if (!validation.ok) return { ok: false, reason: validation.reason }
  const dataBase64 = await fileToBase64(file)
  return {
    ok: true,
    item: {
      id: attachmentId(file.type, file.size, dataBase64.slice(0, 32)),
      mediaType: file.type,
      fileName: file.name || 'image',
      byteSize: file.size,
      dataBase64,
    },
  }
}

export type FileChipResult = { ok: true; chip: ContextChipRef } | { ok: false; refused: RejectedFile }

/**
 * Read a text file (.md etc., #772) into a context chip. Its content travels in
 * the message as a labelled fenced block, exactly like a terminal selection.
 * A file that yields nothing (whitespace only, unreadable) is refused out loud
 * (#1086) — a bare skip left the person believing the attach worked.
 */
export async function readTextFileChip(file: File): Promise<FileChipResult> {
  let text: string
  try {
    text = await file.text()
  } catch (error) {
    console.warn(`flow: could not read attached file ${file.name}`, error)
    return { ok: false, refused: { name: file.name, reason: 'unreadable' } }
  }
  if (text.trim().length === 0) {
    return { ok: false, refused: { name: file.name, reason: 'text-empty' } }
  }
  return {
    ok: true,
    chip: { id: contextChipId('file', text), source: 'file', label: file.name, text },
  }
}

/**
 * Read a network recording into a context chip holding its SUMMARY.
 *
 * A HAR is a few hundred structured records, not a long document: a real
 * capture runs 1–22 MB, and the questions people open one to ask — what
 * failed, what was slow, who was talked to — fit in a few kilobytes. The
 * recording itself stays on disk.
 *
 * `file.path` is Electron's, and it is why the summary can say where the rest
 * is. Absent (a paste, or a stripped build) means the summary does not say.
 */
export async function readHarFileChip(file: File): Promise<FileChipResult> {
  let text: string
  try {
    text = await file.text()
  } catch (error) {
    console.warn(`flow: could not read attached recording ${file.name}`, error)
    return { ok: false, refused: { name: file.name, reason: 'unreadable' } }
  }
  const parsed = readHar(text)
  if (!parsed.ok) {
    // Named for what it is, not for what the parser said: the reader knows
    // they attached a .har, so "this is not JSON" is the useful half.
    console.warn(`flow: ${file.name} is not a HAR — ${parsed.reason}`)
    return { ok: false, refused: { name: file.name, reason: 'har-unreadable' } }
  }
  const filePath = (file as File & { path?: string }).path ?? null
  const summary = harSummaryText({
    fileName: file.name,
    ...(filePath === null ? {} : { filePath }),
    byteSize: file.size,
    summary: parsed,
  })
  return {
    ok: true,
    chip: { id: contextChipId('file', summary), source: 'file', label: file.name, text: summary },
  }
}

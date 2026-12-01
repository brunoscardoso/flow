/**
 * WHERE AN IMAGE BUILD IS — read from BuildKit's plain output as it arrives.
 *
 * BuildKit names each Dockerfile instruction once, when it begins:
 *
 *   #9 [core builder 4/9] RUN uv sync --frozen --no-dev
 *
 * The reader reports the step number, the step count and that instruction,
 * once per new step — never per downloaded file — so a pane can say where its
 * build is without being redrawn on every line.
 */
export interface BuildProgress {
  step: number
  total: number
  /** The instruction being run, shortened for one line. */
  line: string
}

const STEP = /^#\d+ \[[^\]]*?(\d+)\/(\d+)\]\s+(.+)$/
const MAX_LINE = 120

/** One instruction on one line: whitespace collapsed, long ones cut with an ellipsis. */
function shortLine(text: string): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > MAX_LINE ? `${one.slice(0, MAX_LINE - 1)}…` : one
}

/** The step a single output line starts, or null. */
export function buildStepOf(line: string): BuildProgress | null {
  const match = STEP.exec(line.trim())
  if (match === null) return null
  const step = Number(match[1])
  const total = Number(match[2])
  if (!Number.isFinite(step) || !Number.isFinite(total) || total <= 0) return null
  return { step, total, line: shortLine(match[3]) }
}

/**
 * A listener for a build's raw output: it keeps the partial last line, and
 * calls `onProgress` each time a different step begins.
 */
export function buildProgressReader(onProgress: (progress: BuildProgress) => void): (text: string) => void {
  let pending = ''
  let last = ''
  return (text) => {
    const lines = (pending + text).split(/\r?\n/)
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const progress = buildStepOf(line)
      if (progress === null) continue
      const key = `${progress.step}/${progress.total} ${progress.line}`
      if (key === last) continue
      last = key
      onProgress(progress)
    }
  }
}

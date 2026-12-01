/**
 * IMAGES BUILT ONCE PER CODE — a start reuses the image already built for the
 * same build inputs instead of building it again.
 *
 * Every conversation of a project shares one Compose project name, so they
 * share one image name per service (`<project>-<service>`). A start used to
 * run `compose build` for every service that builds, every time: BuildKit sent
 * the whole build context and re-checked every layer, and a switch between two
 * conversations rebuilt each one's code over the other's.
 *
 * Now each built image is also kept under a KEY of what went into it:
 *
 *   flow-<project slug>-<service>:<key>
 *
 * The key is a hash of the build settings (Dockerfile path, target, arguments),
 * the Dockerfile's text and the CONTENT of the build context — read from git
 * as the context's committed tree plus its uncommitted changes and untracked
 * files. Before building, Flow looks for the keyed image: when it exists, the
 * shared name is pointed at it (`docker tag`) and no build runs. After a real
 * build, the result is kept under its key.
 *
 * THE SAFE DIRECTION. When the content cannot be read exactly — no git, a
 * submodule with untracked files, too many untracked files, a diff too big to
 * read whole, extra build contexts — there is NO key, and the service builds
 * as before. A key may over-count (a change the build ignores still changes
 * it); it must never under-count, or a conversation would run code that is
 * not its own.
 *
 * Pure apart from the runners it is handed.
 */
import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve } from 'path'

import { DOCKER_OUTPUT_CAP, type DockerRunner } from './docker-runner'

/** How much of the key goes into the image tag. */
export const IMAGE_KEY_LENGTH = 16
/** More untracked files than this in a build context and the content is not keyed. */
export const MAX_UNTRACKED_FILES = 400
/** Keyed images kept per service; older ones are untagged (their layers stay while anything uses them). */
export const KEPT_IMAGES_PER_SERVICE = 4

const GIT_TIMEOUT_MS = 20_000

interface BuildSection {
  context?: unknown
  dockerfile?: unknown
  dockerfile_inline?: unknown
  target?: unknown
  args?: unknown
  additional_contexts?: unknown
}

function serviceOf(configJson: string, service: string): { build?: unknown; image?: unknown } | null {
  try {
    const parsed = JSON.parse(configJson) as { services?: Record<string, { build?: unknown; image?: unknown } | null> }
    return parsed.services?.[service] ?? null
  } catch {
    return null
  }
}

function buildOf(configJson: string, service: string): BuildSection | null {
  const build = serviceOf(configJson, service)?.build
  return typeof build === 'object' && build !== null ? (build as BuildSection) : null
}

/** Docker-safe lowercase name part. */
function namePart(text: string): string {
  const clean = text
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '')
  return clean === '' ? 'service' : clean
}

/** The repository Flow keeps a service's keyed images under. */
export function keyedImageRepository(projectSlug: string, service: string): string {
  return `flow-${namePart(projectSlug)}-${namePart(service)}`
}

/** The name Compose builds and runs a service's image under: its `image:`, else `<project>-<service>`. */
export function composeImageName(configJson: string, projectName: string, service: string): string {
  const image = serviceOf(configJson, service)?.image
  if (typeof image === 'string' && image.trim() !== '') return image.trim()
  return `${projectName}-${service}`
}

export interface ImageKeyReads {
  /** `git`, run in a folder. */
  git: DockerRunner
  readFile: (path: string) => Promise<string | null>
}

async function git(reads: ImageKeyReads, cwd: string, args: string[]): Promise<string | null> {
  try {
    // Optional locks off: reading never refreshes the project's index file.
    const result = await reads.git.run(args, { cwd, timeoutMs: GIT_TIMEOUT_MS, env: { GIT_OPTIONAL_LOCKS: '0' } })
    if (!result.ok) return null
    // A stream at the cap was cut: what was read is not the whole answer.
    if (result.stdout.length >= DOCKER_OUTPUT_CAP) return null
    return result.stdout
  } catch {
    return null
  }
}

/**
 * The content of a build context as git sees it, or null when it cannot be
 * read exactly. Committed tree + uncommitted changes (submodule contents
 * included) + untracked files with their content hashes.
 */
export async function contextContentKey(context: string, reads: ImageKeyReads): Promise<string | null> {
  const tree = (await git(reads, context, ['rev-parse', 'HEAD:./']))?.trim() ?? ''
  if (!/^[0-9a-f]{7,64}$/.test(tree)) return null
  const status = await git(reads, context, ['status', '--porcelain=v2', '-z', '--untracked-files=all', '--ignore-submodules=none', '--', '.'])
  if (status === null) return null
  if (status === '') return `tree:${tree}`
  const entries = status.split('\0').filter((entry) => entry !== '')
  // A submodule holding untracked files: their content is not in any diff.
  for (const entry of entries) {
    const fields = entry.split(' ')
    const kind = fields[0]
    if ((kind === '1' || kind === '2') && /^S..U$/.test(fields[2] ?? '')) return null
  }
  const diff = await git(reads, context, ['diff', 'HEAD', '--binary', '--submodule=diff', '--no-color', '--no-ext-diff', '--', '.'])
  if (diff === null) return null
  // Untracked files, with paths from here (status speaks from the repository's
  // top, which a symlinked folder cannot be turned back into reliably).
  const listed = await git(reads, context, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.'])
  if (listed === null) return null
  const untracked = listed.split('\0').filter((path) => path !== '')
  if (untracked.length > MAX_UNTRACKED_FILES) return null
  let untrackedHashes = ''
  if (untracked.length > 0) {
    const hashed = await git(reads, context, ['hash-object', '--', ...untracked])
    if (hashed === null) return null
    const lines = hashed.split('\n')
    untrackedHashes = untracked.map((path, at) => `${path}\0${lines[at] ?? ''}`).join('\n')
  }
  const digest = createHash('sha256').update(diff).update('\0\0').update(untrackedHashes).digest('hex')
  return `tree:${tree}:dirty:${digest}`
}

/**
 * The key of the image a service would build, from `compose config --format
 * json`; null when it cannot be stated exactly (the service then builds).
 */
export async function imageKeyOf(configJson: string, service: string, reads: ImageKeyReads): Promise<string | null> {
  const build = buildOf(configJson, service)
  if (build === null || typeof build.context !== 'string' || !isAbsolute(build.context)) return null
  if (build.additional_contexts !== undefined && build.additional_contexts !== null) return null
  const context = build.context
  let dockerfileText: string
  let dockerfileName: string
  if (typeof build.dockerfile_inline === 'string') {
    dockerfileText = build.dockerfile_inline
    dockerfileName = '<inline>'
  } else {
    dockerfileName = typeof build.dockerfile === 'string' && build.dockerfile !== '' ? build.dockerfile : 'Dockerfile'
    const read = await reads.readFile(resolve(context, dockerfileName)).catch(() => null)
    if (read === null) return null
    dockerfileText = read
    // A Dockerfile outside the context is keyed by its text only; its place in the conversation's copy does not matter.
    dockerfileName = isAbsolute(dockerfileName) ? relative(context, dockerfileName) : dockerfileName
  }
  const content = await contextContentKey(context, reads)
  if (content === null) return null
  const args = typeof build.args === 'object' && build.args !== null ? (build.args as Record<string, unknown>) : {}
  const sortedArgs = Object.keys(args)
    .sort()
    .map((name) => [name, args[name] ?? null])
  const settings = JSON.stringify({
    dockerfile: dockerfileName,
    target: typeof build.target === 'string' ? build.target : null,
    args: sortedArgs,
  })
  return createHash('sha256')
    .update(settings)
    .update('\0')
    .update(dockerfileText)
    .update('\0')
    .update(content)
    .digest('hex')
    .slice(0, IMAGE_KEY_LENGTH)
}

/** True when Docker has an image under this name. */
export async function imageExists(runner: DockerRunner, reference: string): Promise<boolean> {
  try {
    const result = await runner.run(['image', 'inspect', '--format', '{{.Id}}', reference], { timeoutMs: GIT_TIMEOUT_MS })
    return result.ok && result.stdout.trim() !== ''
  } catch {
    return false
  }
}

/** Gives an image a second name. False when Docker refused. */
export async function tagImage(runner: DockerRunner, from: string, to: string): Promise<boolean> {
  try {
    return (await runner.run(['tag', from, to], { timeoutMs: GIT_TIMEOUT_MS })).ok
  } catch {
    return false
  }
}

/** The tags to drop from a repository's `docker image ls` lines (`<tag>\t<created>`), newest kept. */
export function tagsToDrop(lines: string, keep: string, limit = KEPT_IMAGES_PER_SERVICE): string[] {
  const rows = lines
    .split('\n')
    .map((line) => line.split('\t'))
    .filter((row) => row.length >= 2 && row[0] !== '' && row[0] !== '<none>')
    .map(([tag, created]) => ({ tag: tag!, created: created! }))
  // Docker lists newest first; keep the one just used whatever its age.
  const others = rows.filter((row) => row.tag !== keep)
  return others.slice(Math.max(0, limit - 1)).map((row) => row.tag)
}

/** Untags a service's oldest keyed images, keeping the newest few and `keep`. Never throws. */
export async function pruneKeyedImages(runner: DockerRunner, repository: string, keep: string): Promise<void> {
  try {
    const listed = await runner.run(['image', 'ls', repository, '--format', '{{.Tag}}\t{{.CreatedAt}}'], { timeoutMs: GIT_TIMEOUT_MS })
    if (!listed.ok) return
    const drop = tagsToDrop(listed.stdout, keep)
    if (drop.length === 0) return
    // `image rm` of a tag another name still holds only removes the tag.
    await runner.run(['image', 'rm', ...drop.map((tag) => `${repository}:${tag}`)], { timeoutMs: GIT_TIMEOUT_MS })
  } catch {
    // keeping an extra image is harmless
  }
}

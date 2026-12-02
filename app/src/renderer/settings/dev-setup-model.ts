/**
 * THE DOCKER DEV SETUP SECTION'S DECISIONS — pure, so they are tested without
 * a DOM: the words on screen, the message that asks the agent for a draft, and
 * which waiting project a delivered draft belongs to.
 */
import type { RunDevSetupProposal } from '../../shared/run-setup'

/** What the conversation's copy of the project is written as in a dev setup (main's dev-setup.ts). */
export const CHECKOUT_TOKEN = '${FLOW_CHECKOUT}'

export const DEV_SETUP_STRINGS = {
  heading: 'Docker for development',
  hint: "Flow runs this project's Compose file with these changes in every conversation, so services can run the conversation's own code and reload it. Leave it empty to run the file as it is.",
  draft: 'Draft it for me',
  draftTitle: 'Ask the agent in the open conversation to write a first version. Nothing is used until you save.',
  draftNoThread: 'Open a conversation first: the agent there writes the draft.',
  drafting: 'Waiting for the agent…',
  insertFolder: 'Insert conversation folder',
  insertFolderTitle: "Insert the place that stands for each conversation's copy of this project",
  check: 'Check',
  checkTitle: 'Ask Docker to read the Compose file with these changes. Nothing is saved.',
  checking: 'Checking…',
  save: 'Save',
  saved: 'Saved. Conversations use it the next time Docker starts.',
  removed: 'Removed. Conversations run the Compose file as it is the next time Docker starts.',
  draftArrived: 'A draft from the agent. Check it, then save it.',
  unavailable: 'This project has no Compose file.',
} as const

/**
 * What a dev setup must get right, learned from real projects whose Compose
 * file was written for production. Each item is a failure seen once: a
 * production build on every start, a dev server that crashed because the
 * project's own dev script does preparation the bare command skips, a sign-in
 * that failed because the base file empties a secret store's address that the
 * project's own local overlay sets again.
 */
export const DEV_SETUP_CHECKLIST = [
  "Look for the project's own opt-in Compose overlays first (docker-compose.*.yml or compose.*.yaml for local, dev or worktree runs). Carry over what they change for running locally: dev Dockerfiles, credential mounts, and environment values the base file empties or turns off. Leave out container names, published ports and memory limits: Flow gives each conversation its own.",
  "Run the project's own dev script (the dev entry in package.json, a Makefile target, a script the README names), not the bare framework command: it often prepares things first.",
  "When the base file sets a production mode (NODE_ENV=production or similar), set development for the services that now run a dev server.",
  'When a kept volume can hold output of an earlier production build, clear it at the start of the command, keeping any cache folder.',
  'Write every dollar sign in a command as $$, so Compose does not read it as one of its variables.',
  'Skip install and generate steps when what they read has not changed since the last start: keep a hash of the lockfile (or schema) in the kept dependency volume and compare it first. A restart should only start the server.',
  "Write every host path and build context with ${FLOW_CHECKOUT} in front (${FLOW_CHECKOUT} alone for the project's top folder), so each one points at this conversation's copy of the project.",
  'Mount a credentials folder read-write when a tool inside the container refreshes its sign-in there.',
] as const

/** The message that asks the agent for a dev setup. */
export function devSetupPrompt(project: string, current: string): string {
  const lines = [
    `Draft a Docker dev setup for ${project}, so its services run this conversation's code and reload it on change instead of building it into an image.`,
    "Read its Compose file and Dockerfiles first, and see which services build the project's own code.",
    ...DEV_SETUP_CHECKLIST.map((item) => `- ${item}`),
  ]
  if (current.trim() !== '') lines.push('Its dev setup today:', '```yaml', current.trimEnd(), '```')
  lines.push(`Put the draft into Flow with the docker_dev_setup_draft tool, with the project name "${project}". Do not run Docker and do not change the project's files.`)
  return lines.join('\n')
}

export interface WaitingDraft {
  rootPath: string
  name: string
  threadId: string
}

/**
 * Which waiting project a delivered draft is for: the one whose conversation
 * sent it and whose name it gives, else the only one that conversation asked
 * for. Null when it cannot be told.
 */
export function waitingFor(waiting: readonly WaitingDraft[], proposal: RunDevSetupProposal): WaitingDraft | null {
  const fromThread = waiting.filter((entry) => entry.threadId === proposal.threadId)
  const name = proposal.project.trim().toLowerCase()
  const named = fromThread.find((entry) => entry.name.trim().toLowerCase() === name)
  if (named !== undefined) return named
  return fromThread.length === 1 ? fromThread[0]! : null
}

/** Text with the checkout token put where the cursor is, and where the cursor goes after it. */
export function insertAt(text: string, start: number, end: number, insert: string): { text: string; cursor: number } {
  const from = Math.max(0, Math.min(start, text.length))
  const to = Math.max(from, Math.min(end, text.length))
  return { text: text.slice(0, from) + insert + text.slice(to), cursor: from + insert.length }
}

/**
 * WORKSPACES — the shapes main and the renderer share.
 *
 * A Workspace groups projects and owns their knowledge. Its structure lives on
 * disk and belongs to the CLI (`planflow-ai workspace …`, the source of truth):
 * the app never derives a Workspace path or a membership itself — main's
 * registry asks the CLI, and these are the answers it hands on.
 *
 * Every answer is a value or a typed refusal. A refusal's `detail` is a
 * sentence a person can read (no commands, paths or setting names —
 * forbidden-pattern #12); its `payload` carries what the asking surface needs
 * to put the question (allowed-pattern #21) — the choices, the commit a
 * committed `flow/` would take, and so on.
 */

/** Every reason the CLI's `workspace` verbs refuse with (src/cli/handlers/workspace-model.ts). */
export const WORKSPACE_CLI_REFUSALS = [
  'invalid-name',
  'invalid-remote',
  'insecure-remote',
  'credentials-in-url',
  'no-workspace',
  'which-workspace',
  'unknown-workspace',
  'unknown-project',
  'not-a-git-repo',
  'unreadable-remote',
  'committed-flow',
  'dirty-code',
  'keeps-own-knowledge-repo',
  'linked-elsewhere',
  'malformed-workspace',
  'not-a-workspace-repo',
  'malformed-local-map',
  'already-joined',
  'clone-failed',
  'commit-failed',
  'invalid-description',
  'sync-busy',
  'invalid-roots',
  'duplicate-name',
  'same-workspace',
  'project-exists',
  'default-workspace',
  'unconfirmed',
  'sole-copy',
  'remote-exists',
  'merge-in-progress',
  'invalid-branch',
  'branch-diverged',
  'remote-unreadable',
  'failed',
] as const

export type WorkspaceCliRefusal = (typeof WORKSPACE_CLI_REFUSALS)[number]

/**
 * The refusal the app adds: `unavailable` (the CLI answered nothing usable:
 * too old, timed out, crashed).
 */
export type WorkspaceRefusalReason = WorkspaceCliRefusal | 'unavailable'

export interface WorkspaceRefusal {
  ok: false
  reason: WorkspaceRefusalReason
  /** A sentence for a person. */
  detail: string
  /** The CLI's structured payload, minus `action` / `refused` / `detail`. Empty when there is none. */
  payload: Record<string, unknown>
}

export type WorkspaceAnswer<T> = ({ ok: true } & T) | WorkspaceRefusal

export interface WorkspaceSummary {
  /** What THIS computer calls it — a rename is local; teammates keep their own names. */
  name: string
  /** The name in the shared repository, what a teammate who never renamed it sees; absent from an older CLI. */
  sharedName?: string
  /** The Workspace's folder name on this machine — its handle everywhere in the app. */
  slug: string
  path: string
  remote: string | null
  /** The branch this Workspace syncs on here, or null when the CLI does not say (an older one) or it is on none. */
  branch: string | null
  /** The last time Flow moved it to another branch by itself, or null. */
  branchMove: WorkspaceBranchMove | null
  /**
   * The Default Workspace — the one every project lands in unless a person
   * moves it, and the one that can't be deleted. A local notion (the CLI's
   * `default: true`); false when the CLI does not say.
   */
  isDefault: boolean
}

export interface WorkspaceProject {
  /** The remote identity (`host/owner/repo`), or `local:<slug>` for a repo with no remote. */
  id: string
  name: string
  slug: string
  remotes: string[]
  description: string | null
  /** This machine's checkout — the project root — or null when none is known here. */
  localPath: string | null
  /** The project's knowledge folder (what `<repo>/flow` links to). */
  flowPath: string
}

export interface WorkspaceListing extends WorkspaceSummary {
  projects: WorkspaceProject[]
}

export interface WorkspacesList {
  /** The Flow folder, as the CLI resolves it — the app never resolves it itself. */
  flowFolder: string
  workspaces: WorkspaceListing[]
  /** Folders that are not readable Workspaces — reported, never fatal. */
  unreadable: Array<{ workspace: string; detail: string }>
}

/** Which Workspace and project a repo is (the CLI's `workspace status --target`). */
export interface WorkspaceMembership {
  flowFolder: string
  target: string
  /** Null when the repo is in no Workspace — not an error. */
  workspace: WorkspaceSummary | null
  project: WorkspaceProject | null
  /** Whether `<repo>/flow` already links to the project's folder. */
  linked: boolean
  via: 'flow-link' | 'local-path' | 'remote' | null
  siblings: WorkspaceProject[]
  alsoIn: string[]
}

/**
 * The Workspace each root belongs to (by this machine's checkouts), or null —
 * THE one membership answer every app surface reads (the renderer never
 * re-derives it from paths). `project` is the Workspace project's id;
 * `linked` says whether `<root>/flow` already resolves into that project's
 * folder (the CLI's `flowPath`).
 */
export interface WorkspaceRootMembership {
  roots: Array<{ root: string; workspace: string | null; project: string | null; linked: boolean }>
}

/**
 * FR-3's auto-suggest: an opened repo that a local Workspace lists (by its
 * remote, or by this machine's record of its folder) but whose knowledge is
 * not linked there yet. `none` is every other case.
 */
export type WorkspaceSuggestion =
  | { kind: 'none' }
  | { kind: 'link'; workspace: WorkspaceSummary; project: WorkspaceProject; via: 'local-path' | 'remote' }

/** What `<repo>/flow` was before a link, and where it is now. Nothing is ever deleted. */
export type WorkspacePreviousFlow =
  | { kind: 'none' }
  | { kind: 'workspace-link' }
  | { kind: 'link' }
  | { kind: 'folder'; keptAt: string }
  | { kind: 'committed-folder'; keptAt: string }

export interface WorkspaceLinkResult {
  workspace: WorkspaceSummary
  project: WorkspaceProject
  link: 'created' | 'unchanged'
  previous: WorkspacePreviousFlow
  projectAdded: boolean
  /** The one code-repo commit a committed `flow/` took, when it took one. */
  commit: { sha: string; message: string; files: number } | null
}

export interface WorkspaceJoinResult {
  workspace: WorkspaceSummary
  /**
   * Workspaces here that only pointed at the joined repository: they let go
   * of it and keep their own knowledge on this computer.
   */
  disconnected?: WorkspaceSummary[]
  linked: WorkspaceProject[]
  noLocalCheckout: WorkspaceProject[]
  /** Projects whose checkout needs a person first; `refusal` is the CLI's payload for it. */
  needsReview: Array<WorkspaceProject & { refusal: Record<string, unknown> }>
  /**
   * The CLI's remote-only matches: a checkout this machine knows (its
   * `localPath`) whose remote matches a project. NEVER linked by the join.
   */
  candidates: WorkspaceProject[]
  /**
   * The projects OPEN in Flow that look like one of the joined Workspace's —
   * by remote, which a Workspace file can name for any repository. Proposed
   * only: the Join dialog shows them unticked, and nothing is linked until the
   * person presses "Add these projects" (an ordinary `workspaces:link` each).
   */
  openCandidates: Array<{ root: string; project: WorkspaceProject }>
}

export type WorkspacesChangeCause =
  | 'created'
  | 'linked'
  | 'joined'
  | 'current'
  | 'task-projects'
  | 'described'
  | 'migrated'
  | 'renamed'
  | 'moved'
  | 'deleted'
  | 'placement'
  /** A Workspace was connected to, or disconnected from, a shared repository. */
  | 'remote'

export interface WorkspacesChangedEvent {
  cause: WorkspacesChangeCause
}

// ── Every project in a Workspace: the migration and placing a new project ──

/** What `<repo>/flow` held before it moved in, and how much of it came along. */
export interface WorkspaceImported {
  files: number
  skipped: number
  renamed: number
}

/** The one code-repo commit a committed knowledge folder takes — shown before it is made. */
export interface WorkspacePendingCommit {
  message: string
  files: number
  from: string
  to: string
}

/** The CLI's `workspace migrate` answer, rebuilt field by field. */
export interface WorkspaceMigrateResult {
  dryRun: boolean
  workspace: WorkspaceSummary & { created: boolean }
  migrated: Array<{ root: string; project: WorkspaceProject; previous: WorkspacePreviousFlow; imported: WorkspaceImported | null }>
  unchanged: string[]
  pending: Array<{ root: string; reason: 'committed-folder'; commit: WorkspacePendingCommit }>
  failed: Array<{ root: string; reason: string; detail: string }>
}

/**
 * A project that is not in a Workspace yet, and why — what the switcher's
 * "Needs attention" rows draw. `root` is data (the button's target), never
 * shown as text; `name` is the folder's name.
 */
export type WorkspacePlacementIssue =
  | {
      kind: 'pending'
      root: string
      name: string
      /** The Workspace it is waiting to move into. */
      workspace: string
      workspaceName: string
      commit: WorkspacePendingCommit
      /** Why the last "Move it in" did not finish, as a plain sentence — null until one failed. */
      problem: string | null
    }
  | {
      kind: 'failed'
      root: string
      name: string
      /** A plain sentence (no paths, commands or setting names). */
      reason: string
    }

/** `workspaces:placement` — the projects outside every Workspace, and why. */
export interface WorkspacePlacementState {
  /** True until the first launch's migration has run (or found nothing to do). */
  migrating: boolean
  issues: WorkspacePlacementIssue[]
}

/** The answer to a delete asked without confirmation: what would move to Default. */
/** Take one project out of one Workspace (`workspace remove-project`). */
export interface WorkspaceRemoveProjectRequest {
  /** The Workspace it leaves. */
  slug: string
  /** The project, by id. */
  project: string
}

export interface WorkspaceRemoveProjectResult {
  workspace: string
  project: string
  /** The Workspace on this computer that still has the project, or null. */
  keptIn: string | null
}

export interface WorkspaceDeleteResult {
  workspace: string
  /** The projects that moved into Default. */
  moved: string[]
}

// ── A thread's projects, chosen from its messages (the context gate) ────────

/** One project a thread's context gained or could gain. `root` is data, never shown as text. */
export interface ThreadContextProject {
  /** The project's checkout on this machine — what the thread attaches. */
  root: string
  /** The project's name, as the Workspace calls it. */
  name: string
}

/**
 * `threads:contextChosen` — the first message of a Workspace thread added
 * these projects before its session started. Rendered as removable chips;
 * removing one is the ordinary detach.
 */
export interface ThreadContextChosenEvent {
  threadId: string
  added: ThreadContextProject[]
  source: 'gate'
}

/**
 * `threads:contextOffer` — a later message looks like it needs another project
 * of the Workspace. An OFFER only: nothing is attached until the person accepts
 * (the ordinary attach). `reason` is one plain sentence.
 */
export interface ThreadContextOfferEvent {
  threadId: string
  project: ThreadContextProject
  reason: string
}

// ── Workspace sync — one git sync per Workspace (Phase 8) ──────────────────

/**
 * Where a Workspace's sync stands, for the UI.
 *
 *  · `idle` — nothing has run this session (or a retry is due shortly);
 *  · `syncing` — the CLI's `workspace sync` is running;
 *  · `synced` — everything here is in the shared repository and its changes are here;
 *  · `paused` — a person must decide (`asks`) or settle a merged version (`reviews`);
 *    nothing retries on its own while paused;
 *  · `offline` — the shared repository could not be reached; a retry is scheduled;
 *  · `error` — sync can't run as things are (`detail` says why);
 *  · `local-only` — the Workspace has no shared repository; changes stay here;
 *  · `no-access` — the shared repository refused this person's access; changes
 *    stay here, nothing retries on its own ("Sync now" tries again);
 *  · `review` — an agent settled what met and the merge is committed HERE,
 *    waiting for a person's review (`review`). Nothing is shared until they
 *    agree: every sync only commits this computer's work, and only an agree
 *    publishes. `detail` says why the last share did not go out, when it didn't.
 */
export type WorkspaceSyncState = 'idle' | 'syncing' | 'synced' | 'paused' | 'offline' | 'no-access' | 'error' | 'local-only' | 'review'

/** How one ask or review may be settled (the CLI's `--take`); `file` means "this text" — the app sends `text`. */
export type WorkspaceSyncTake = 'ours' | 'theirs' | 'merged' | 'file'

/** A same-topic collision or a decision both sides changed: a person chooses. */
export interface WorkspaceSyncAsk {
  /** Stable for exactly this content on both sides. */
  id: string
  kind: 'decision' | 'same-feature' | 'overlapping-anchors' | 'same-discovery'
  /** What the collision is about, in the Workspace's own words. */
  topic: string
  /** The Workspace-relative file the decision is about — data for `resolve`, never shown as text. */
  path: string
  /** Where the Workspace's side lives (the same path, or the other file of a cross-file collision). */
  existingPath: string
  /** What the Workspace already says. */
  existing: string | null
  /** This computer's version. */
  incoming: string | null
  /** Git's clean merge of the two, when there is one. */
  merged: string | null
  anchors?: string[]
  /** An intent document (decision, discovery) an agent may merge from `base`, `existing` and `incoming`. */
  agentMergeable?: true
  /** agentMergeable only: the common ancestor's text (null when new on both sides). */
  base?: string | null
  /** agentMergeable only: git's name for whoever last changed the Workspace side, or null. */
  theirAuthor?: string | null
  /** overlapping-anchors only: `'both'` means keeping both notes unchanged is the expected answer. Additive. */
  suggested?: 'both'
  truncated: boolean
  options: WorkspaceSyncTake[]
}

/** A file both sides changed that needs a merged version (an agent may draft it). */
export interface WorkspaceSyncReview {
  id: string
  kind: 'conflict' | 'add-add' | 'modify-delete'
  path: string
  base: string | null
  existing: string | null
  incoming: string | null
  /** The working copy with conflict lines, when there is one. */
  conflicted: string | null
  /** An intent document (plan, discovery, decision) an agent may merge. */
  agentMergeable?: true
  /** agentMergeable only: git's name for whoever last changed the Workspace side, or null. */
  theirAuthor?: string | null
  truncated: boolean
  options: WorkspaceSyncTake[]
}

/** `workspaces:syncStatus` — one Workspace's sync, built field by field in main. */
/** Why Flow moved a Workspace's branch by itself. */
export interface WorkspaceBranchMove {
  from: string
  to: string
  reason: 'pull-request-required' | 'followed'
  /** ISO time. */
  at: string
}

/**
 * WHY a sync could not exchange — set only when the remote said something a
 * person can act on by changing the branch or the repository:
 *   · `pull-request-required` — the branch only accepts pull requests;
 *   · `author-not-allowed` — the remote refuses the commits' email;
 *   · `access` — this person's access was refused;
 *   · `not-signed-in` — git had no credential for the host and Flow could not
 *     sign it in; a sign-in fixes it, nothing is wrong with the access;
 *   · `declined` — another rule of the repository declined the push;
 *   · `unrelated-history` — the branch holds a history unrelated to this Workspace.
 */
export type WorkspaceSyncCause = 'pull-request-required' | 'author-not-allowed' | 'access' | 'declined' | 'unrelated-history' | 'not-signed-in'

export interface WorkspaceSyncStatus {
  state: WorkspaceSyncState
  /** See `WorkspaceSyncCause`; absent when there is none to name. */
  cause?: WorkspaceSyncCause
  /** ISO time of the last complete sync — kept across restarts — or null. */
  lastSyncedAt: string | null
  /** One plain sentence when there is something to say (no paths, commands or setting names). */
  detail: string | null
  /** `paused` only: what needs a person's choice. */
  asks: WorkspaceSyncAsk[]
  /** `paused` only: what needs a merged version. */
  reviews: WorkspaceSyncReview[]
  /**
   * The agent-decided merge waiting for review, and the items still waiting
   * for a person after the agreed part was shared. Absent when there is none.
   */
  review?: WorkspaceMergeReview
}

/** `workspaces:syncChanged` — sent only when a Workspace's status actually changed. */
export interface WorkspaceSyncChangedEvent {
  slug: string
  status: WorkspaceSyncStatus
}

/**
 * `workspaces:resolve` — settle one paused item. `take: 'text'` sends the
 * merged text itself (main hands it to the CLI); a file path is never accepted
 * from the renderer.
 */
/**
 * `id` is the ask's or review's own id from the status the person was shown:
 * the CLI decides exactly that item, and refuses (`stale`) when the content
 * changed since. `path` is the item's file, kept for the CLI and older callers.
 */
export type WorkspaceResolveRequest =
  | { slug: string; id?: string; path: string; take: 'ours' | 'theirs' | 'merged' }
  | { slug: string; id?: string; path: string; take: 'text'; text: string }

/** `stale`: the item changed since the person looked — the status carries what is waiting now. */
export type WorkspaceResolveRefusal = 'unknown-workspace' | 'not-waiting' | 'invalid-take' | 'stale' | 'failed'

export type WorkspaceResolveResult =
  | { ok: true; status: WorkspaceSyncStatus }
  | { ok: false; reason: WorkspaceResolveRefusal; detail: string; status: WorkspaceSyncStatus }

// ── Agent-decided conflicts — what the decider did, for the review ──────────

/** Every kind of item a sync can wait on (an ask's or a review's `kind`). */
/** `combine`: two Workspaces set up separately were combined — one item, agreed as a whole. */
export type WorkspaceMergeItemKind = WorkspaceSyncAsk['kind'] | WorkspaceSyncReview['kind'] | 'combine'

/**
 * How the agent settled an item — the stable key a review groups by:
 *   · `kept-both` — two different notes on the same code: both kept unchanged;
 *   · `took-theirs` / `kept-mine` — one side kept as it is;
 *   · `merged` — the agent wrote one text from both sides;
 *   · `identical` — both sides said the same thing.
 */
export type WorkspaceMergeGroupKey = 'combined' | 'kept-both' | 'took-theirs' | 'kept-mine' | 'merged' | 'identical'

/** What an agent decision applied (the CLI's take; `file` = the agent's merged text). */
export type WorkspaceAgentTake = 'ours' | 'theirs' | 'file'

/**
 * Why an item was left for a person:
 *   · `agent-unavailable` — the agent could not be asked (every item falls back to a person);
 *   · `decision-document` / `deletion` — the agent only suggests on these, never decides;
 *   · `truncated` / `one-sided` — not decided blind;
 *   · `unsure` — the agent said it could not tell;
 *   · `unreadable-answer` — the agent's answer for it could not be read;
 *   · `could-not-merge` — the agent could not write one text from both sides;
 *   · `cap` — this run's limit on merges was reached;
 *   · `not-offered` — the agent's answer is not a choice this item accepts.
 */
export type WorkspaceNeedsYouReason =
  | 'agent-unavailable'
  | 'decision-document'
  | 'deletion'
  | 'truncated'
  | 'one-sided'
  | 'unsure'
  | 'unreadable-answer'
  | 'could-not-merge'
  | 'cap'
  | 'not-offered'

/** The agent's verdict word for one item. */
export type WorkspaceAgentVerdict = 'ours' | 'theirs' | 'both' | 'merge' | 'unsure'

/** What the agent would do with an item it may not decide alone. */
export interface WorkspaceAgentSuggestion {
  verdict: WorkspaceAgentVerdict
  /** The agent's one-line reason. */
  reason: string
  /** A merged text the agent drafted, when it suggested a merge. */
  content?: string
}

/**
 * Where one item of a review stands:
 *   · `pending` — the agent's decision, not looked at yet (committed here, not shared);
 *   · `agreed` — a person agreed (or decided it): it goes out with the next share;
 *   · `disagreed` — a person disagreed; the Workspace's version is kept and this
 *     computer's text held aside while the agent tries again;
 *   · `redone` — the agent decided it again with the person's reason (still held aside);
 *   · `needs-you` — a person decides it directly (the agent may not, could not,
 *     or was disagreed with twice); held aside meanwhile;
 *   · `held` — held aside on this computer with no decision Flow remembers.
 */
export type WorkspaceMergeItemState = 'pending' | 'agreed' | 'disagreed' | 'redone' | 'needs-you' | 'held'

/** The agent's second decision for a disagreed item. */
export interface WorkspaceMergeRedo {
  take: WorkspaceAgentTake
  /** The agent's one-line reason. */
  reason: string
  /** The merged text, when the redo wrote one. */
  content?: string
}

export interface WorkspaceMergeReviewItem {
  id: string
  /** Workspace-relative path — data for main, never shown as text. */
  path: string
  kind: WorkspaceMergeItemKind
  take: WorkspaceAgentTake
  /** The agent's one-line reason. */
  reason: string
  state: WorkspaceMergeItemState
  /** The person's reason, once they disagreed. */
  disagreedReason?: string
  /** `redone`: what the agent decided the second time. */
  redo?: WorkspaceMergeRedo
  /** `needs-you` after a redo: what the agent would do. */
  suggestion?: WorkspaceAgentSuggestion
}

export interface WorkspaceMergeReviewGroup {
  key: WorkspaceMergeGroupKey
  count: number
  items: WorkspaceMergeReviewItem[]
}

export interface WorkspaceMergeReviewNeedsYou {
  id: string
  path: string
  kind: WorkspaceMergeItemKind
  reason: WorkspaceNeedsYouReason
  suggestion?: WorkspaceAgentSuggestion
  /** `needs-you` until the person decides it (`agreed`). Never agreed in bulk. */
  state: 'needs-you' | 'agreed'
}

/** An item whose Workspace version was kept while this computer's text waits aside. */
export interface WorkspaceMergeReviewHeld {
  id: string
  path: string
  kind: WorkspaceMergeItemKind
  /** ISO time it was held. */
  heldAt: string
  /** Where the item stands (its group or "needs you" entry's state); `held` when Flow remembers no decision for it. */
  state?: WorkspaceMergeItemState
}

/**
 * One agent-decided merge, committed on this computer and not yet shared:
 * the decisions grouped by how they were settled, what was left for a person,
 * and what is held aside. Built in main from the decider and the CLI's answer.
 */
export interface WorkspaceMergeReview {
  /** ISO time the merge was made. */
  mergedAt: string
  groups: WorkspaceMergeReviewGroup[]
  needsYou: WorkspaceMergeReviewNeedsYou[]
  held: WorkspaceMergeReviewHeld[]
}

/**
 * `workspaces:reviewAgree` — agree to items of the review: by `ids`, a whole
 * `group`, or `allGroups` ("Agree to all groups": every group item a person
 * may agree to, never "Needs you"). Exactly one of the three. Items that need
 * a person's own choice are never agreed in bulk (refused `needs-decision`).
 * The agreed part is shared at once: items nobody has looked at yet are held
 * back first (they show as `held`, still in their group, and can be agreed
 * later); agreeing every group holds nothing back.
 */
export interface WorkspaceReviewAgreeRequest {
  slug: string
  ids?: string[]
  group?: WorkspaceMergeGroupKey
  allGroups?: true
}

/** `workspaces:reviewDisagree` — the reason is required; the agent tries ONCE more with it. */
export interface WorkspaceReviewDisagreeRequest {
  slug: string
  ids: string[]
  reason: string
}

/** `workspaces:reviewDecide` — a person decides one item directly (`text` sends the text itself). */
export type WorkspaceReviewDecideRequest =
  | { slug: string; id: string; take: 'ours' | 'theirs' }
  | { slug: string; id: string; take: 'text'; text: string }

/**
 *   · `not-waiting` — nothing (or not that item) waits for review;
 *   · `needs-decision` — the request would agree items a person must choose for;
 *   · `reason-required` — a disagreement without a reason;
 *   · `not-allowed` — the item can't be settled that way in the state it is in;
 *   · `stale` — the item changed since it was merged;
 *   · `not-shared` — the agreed changes were NOT shared (the sentence says why);
 *   · `failed` — Flow could not do it just now.
 */
export type WorkspaceReviewRefusal = 'unknown-workspace' | 'not-waiting' | 'needs-decision' | 'reason-required' | 'not-allowed' | 'stale' | 'not-shared' | 'failed'

/** `detail` is a plain sentence. */
export type WorkspaceReviewResult =
  | { ok: true; status: WorkspaceSyncStatus }
  | { ok: false; reason: WorkspaceReviewRefusal; detail: string; status: WorkspaceSyncStatus }

// ── Shared merge reasons — the Workspace's record of decisions and why ──────

/**
 * One recorded merge decision, as the CLI's `merge-decision list` answers it
 * (rebuilt field by field in main). `path` and `project` are data for a
 * label, never shown as a path.
 */
export interface WorkspaceMergeReason {
  id: string
  kind: WorkspaceMergeItemKind
  project: string
  path: string
  /** What the path held afterwards (`ours` | `theirs` | `merged` | `file` | `both`). */
  take: string
  /** One line of what was taken. */
  summary: string
  /** One line of why (may be empty for an agreed decision). */
  reason: string
  outcome: 'agreed' | 'disagreed'
  /** Git's name for whoever recorded it, or null. */
  author: string | null
  /** ISO time it was recorded. */
  ts: string
}

/** `workspaces:mergeReasons` — the Workspace's live (not removed) decisions. */
export interface WorkspaceMergeReasonsRequest {
  slug: string
}

/** `workspaces:removeMergeReason` — withdraw one recorded decision (a removal line; nothing is rewritten). */
export interface WorkspaceRemoveMergeReasonRequest {
  slug: string
  id: string
}

/** `detail` is a plain sentence (no paths, commands or setting names). */
export type WorkspaceMergeReasonsResult =
  | { ok: true; reasons: WorkspaceMergeReason[] }
  | { ok: false; detail: string }

// ── Intent documents — what the agent decides about with care ──

/** What kind of intent document an item is — the word a sentence uses. */
/** `note`: any other markdown note of a project (a feature, an error, a learned note). */
export type IntentDocumentKind = 'decision' | 'plan' | 'discovery' | 'note'

// ── Connecting a Workspace to a shared repository ───────────────────────────

/** Where Flow can CREATE a repository: the hosts whose own tool this computer is signed in to. */
export type WorkspaceHostProvider = 'github' | 'azure'

/**
 * `workspaces:hostTools` — which hosts can create a repository from here, and
 * where. Anything else (GitLab, Bitbucket, a server of the team's own) is
 * connected to by its address, never created.
 */
export interface WorkspaceHostTools {
  github: {
    /** The GitHub tool is installed and signed in. */
    available: boolean
    login?: string
    /** The signed-in account first, then its organizations. */
    owners: Array<{ login: string; type: 'user' | 'org' }>
  }
  azure: {
    /** The Azure tool with its DevOps extension is installed and signed in. */
    available: boolean
    organizations: Array<{ name: string; projects: string[] }>
    /** A sentence when there is nothing to choose from, saying why. */
    detail?: string
  }
}

/** `workspaces:createRemote` — make a PRIVATE repository on a signed-in host, then connect the Workspace to it. */
export type WorkspaceCreateRemoteRequest =
  | { slug: string; provider: 'github'; owner: string; name: string; replace?: boolean; branch?: string }
  | { slug: string; provider: 'azure'; organization: string; project: string; name: string; replace?: boolean; branch?: string }

/**
 * `workspaces:setRemote` — connect a Workspace to an existing repository on any
 * git host. `replace: true` only when a person chose to change the one it has.
 */
export interface WorkspaceSetRemoteRequest {
  slug: string
  remote: string
  replace?: boolean
  /** The branch to sync on there — checked by the sync that follows, and put back when it can't be used. */
  branch?: string
}

/** `workspaces:branches` — the branches of the Workspace's repository, or of `remote` (a connect not made yet). */
export interface WorkspaceBranchesRequest {
  slug: string
  remote?: string
}

/** Where a suggested branch came from — the dialog labels it, never picks silently. */
export type WorkspaceBranchSuggestionSource = 'current' | 'in-use' | 'default' | 'new'

export type WorkspaceBranchesResult =
  | {
      ok: true
      branches: Array<{ name: string; pullRequestOnly: boolean }>
      defaultBranch: string | null
      suggestion: { name: string; source: WorkspaceBranchSuggestionSource }
    }
  | { ok: false; reason: WorkspaceRemoteRefusal; detail: string }

/** `workspaces:setBranch` — choose the branch a Workspace syncs on; checked by a sync, put back when unusable. */
export interface WorkspaceSetBranchRequest {
  slug: string
  branch: string
}

/** Why connecting or disconnecting did not happen. */
export type WorkspaceRemoteRefusal =
  | WorkspaceRefusalReason
  | 'invalid-request'
  | 'tool-missing'
  | 'not-signed-in'
  | 'name-taken'
  | 'no-permission'
  | 'timed-out'
  /** The chosen branch can't be used (see `cause`); the Workspace was put back on the branch it had. */
  | 'branch-unusable'

/**
 * The answer to connect / create / disconnect. On success `remote` is the
 * address the Workspace now shares through (null after a disconnect) and
 * `status` is the sync that ran right after it. A refusal's `detail` is a plain
 * sentence; `suggestion` a free repository name to offer; `created` the
 * address of a repository that WAS created but could not be connected — the
 * person can still connect to it by its address.
 */
export type WorkspaceRemoteResult =
  | { ok: true; remote: string | null; status: WorkspaceSyncStatus }
  | {
      ok: false
      reason: WorkspaceRemoteRefusal
      detail: string
      suggestion?: string
      created?: string
      /** `branch-unusable`: why, so the dialog can ask for another branch. */
      cause?: WorkspaceSyncCause
      /** `branch-unusable`: the branch the Workspace was put back on. */
      restored?: string | null
    }

// ── Signing a Workspace's git in ────────────────────────────────────────────

/** A host Flow knows how to sign git in to. */
export type WorkspaceSignInHost = 'azure' | 'github'

/** `workspaces:signInOptions` — what the Sign in dialog can offer for one Workspace. */
export interface WorkspaceSignInOptions {
  /** Whose sign-in, or null for a host Flow has no special way in for (a token still works). */
  host: WorkspaceSignInHost | null
  /** The browser way: offered (Azure DevOps with the Azure CLI), shown with its reason (no Azure CLI), or not shown. */
  browser: 'available' | 'tool-missing' | 'not-offered'
}

/** `workspaces:signInToken` / `workspaces:signInBrowser` — a sign-in is followed by one sync, whose status is the answer. */
export type WorkspaceSignInResult =
  | { ok: true; status: WorkspaceSyncStatus }
  | { ok: false; detail: string; cancelled?: true }

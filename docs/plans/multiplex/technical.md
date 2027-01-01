# Multiplex technical spec

Discovery draft · 2026-12-30 · [Interaction contract](ux.md) · [Decision register](README.md#decisions-from-discovery)

## Existing boundaries

| Source inspected | What it establishes |
| --- | --- |
| SDD 1f43047, src/tools/ensemble.ts | Parallel dispatch of one prompt and a comparison of verdicts. The call has no ongoing room membership. |
| SDD, src/tools/session.ts and src/daemon/session.ts | Daemon sessions serialize turns per session and persist state. Standalone state is process-local. The session API supports handoff, so identity policy must be explicit. |
| Omni 410068cb9, docs/agents.md, Channels and messages | Channels have members, sequence cursors, history and replies. Message bodies have a 16 KiB limit. Event previews are redacted. Channel posting and targeted wake-up are distinct operations. |
| omni-mods 8a745a10, mods/loops/src/core/types.ts | A room groups threads. A thread has one agent and an optional backing conversation ID. Existing thread pins organize navigation. Message pins need a separate representation. |

The integration gap is mapping a durable discussion member to an executable session. Verify whether channel membership and history work for non-pane participants. A channel event preview cannot serve as the full prompt.

## Ownership and reuse

Loops owns discussion state and scheduling through the existing multiplex coordinator. Native agent-runtime owns participant sessions, approval flows, tool permissions and chat rendering. Loops Indexer supplies authorized history on demand. SDD remains available for agent-initiated delegation. Opening, reading and closing a discussion must work without a second dispatch path or session store.

### Host contract for the owner preview

Ordinary Omni surface reads allow observers and some granted clients (omni/core/omni-mods/src/rpc/ui.rs, ui_reader). The refusal in omni-mods 52e631fd protects saved content but also blocks the owner. Reusing normal chat grants alone does not satisfy the owner-only preview requirement.

| Required result | Smallest integration to verify |
| --- | --- |
| Only the owner can open a saved discussion | Verify the host-authenticated user against its stored owner before reading data. |
| Only the owner can see the resulting preview | Preserve protection across initial render, updates, subscriptions, window creation, reconnect and close. |
| Only Loops supplies preview data | Verify the sender on the existing intent path. Never trust a caller-supplied identity. |

Use existing host capabilities where they satisfy these checks. Keep changes opt-in and ordinary chat unchanged. No parallel account database or permission system. Verify real desktop open and close, non-owner refusal and no stale preview after close. Retain full repository checks. Review later collaboration features independently.

## Minimum records

- **Discussion** — Stable ID, parent room, run state, policy revision, remaining turn budget and ordered event cursor.
- **Member** — Stable seat ID, display name, provider/model, backend session reference, membership generation, role, allowed context and tool grants. A display name is never a routing key.
- **Post** — ID, discussion sequence, author, optional parent, addressed members, revision, content and publication references. Track questions and answers by ID. Keep audience separate from the requested speakers.
- **Pin and publication** — Pin actor, target and revision. Each publication has owner, immutable version, size, media type, digest and a managed storage reference. Verify authorization on each read. Do not give agents arbitrary path access through attachments.
- **Turn** — Request ID, trigger IDs, member generation, input cursor, policy revision, state, backend receipt, outputs and terminal reason. Track provider consumption separately from user-visible posts.

## Speaking policy

Freeze eligible participants and shared input at opening. Withhold peer answers, file publications and derived notifications until release. Verify isolation for shared workspaces and native messaging before claiming independence. Report missing participants explicitly. A mode change increments the policy revision and rechecks queued work before it starts.

Release completed answers together when all settle or the configurable deadline expires. Persist the deadline across restart. Exclude overdue seats for that round only. Hold late results outside public history. A switch to Mentions only must suppress automatic open discussion.

In open discussion each eligible agent evaluates every incoming public post. No routing model selects a subset. Track evaluation by member generation and post ID. Serialize busy members without losing posts. A silent abstention creates no public event. Keep assignment completion independent of active or observer status. Test that a finished agent can abstain on one post and answer the next without reactivation. Exclude observers from scheduled evaluations. Count evaluations against the visible budget. For N active agents an agent-authored post can require N−1 evaluations even if nobody speaks. Budget exhaustion must surface pending work. For a mention, hold peer replies until the named seat responds or priority expires. Mentions only suppresses unsolicited turns. Nominations require user confirmation and never elevate grants.

## Context, work and stopping

- **Recall.** The Omni mod at omni-mods/mods/loops-indexer/mod.json declares search, outline, anchors and read. Support on-demand search across all Loops available to each agent under its normal Omni identity. Enforce source access separately from permission to publish to the discussion. Verify visibility on results, snippets, direct reads and original sources. Test whether multiplex posts and file references are indexed and whether held drafts can leak via underlying session logs. A query filter alone is insufficient access control. Surface index lag or failure.
- **Conversion.** Persist the first shared sequence. Test that earlier messages, pins, files and reply previews do not appear automatically through feed backfill, reconnect, catch-up or prompt assembly. Preserve independent Loops Indexer permissions. Test both authorized and denied lookups of an earlier post. Conversion itself grants no additional access.
- **Reset.** Advance the discussion generation, invalidate pending actions and isolate late outputs. Give each seat a new session without transcript replay. Retain searchable public records. Verify source-session isolation when converting a thread or inviting an existing agent. Block unsupported transitions visibly.
- **Assignments.** Track owner, objective, completion evidence, blocked reason and status independently from speaker state. End autonomous work on completed assignments and settled discussion, exhausted budget or inability to progress. Abstaining never completes a task. Link proposed revisions and forks to immutable parent versions. Record pin type and actor.
- **Emergency stop.** Close admission at seat or discussion scope before requesting backend cancellation. Invalidate queued work and retries, include associated tool jobs and reject stale publications. Other seats remain active after a single stop. Reconcile each receipt, expose unknown outcomes and require explicit resume. Test concurrent stop, reset, late tool completion and reconnect.

## Authority and delegated work

- Enforce user-only pin mutation on every path. Reject agent, leader, subagent and forged pin changes. Test all four pin types. Removing a pin preserves its source.
- Persist seat and room stop flags outside session generations. Check both at admission, retries and publication. Clearing context or resuming one scope cannot lift another stop. Require an authenticated user resume.

- Authenticate the owning user for invitations, removal, participation changes and leader appointment. Reject forged membership requests from members, leaders and subagents. On removal invalidate membership before cancelling room work, reject late output, retain attribution and mark unfinished assignments for reassignment. Clear leadership if applicable. Ordinary session failure does not remove a member.
- Validate leadership at assignment time. A leader can assign work, request investigation and coordinate replies. The assignee uses its own Omni grants and approvals. Leadership has no moderation powers. Test a stale leader action after replacement.
- Link delegated jobs to the originating participant, assignment and discussion generation. Subagents receive no room identity or independent posting rights. Account for child work in the discussion budget. Include descendants in scoped cancellation, retry suppression and reconciliation. Avoid stopping unrelated work in an existing session.
- Verify emergency stops remain in force after reconnect and context reset until explicit user resume. Test a child ignoring cancellation, a late retry and a completed artifact. Show unresolved jobs until confirmed. Resume cannot recreate cleared turns.

## Review requirements

- Validate typed agent actions for posting, replying to a post, addressing seat IDs, asking the user, publishing a file and abstaining. Check membership, parent visibility and grants server-side. Plain text cannot request work.
- Keep independent outputs outside shared history until release. Assign public sequence numbers at release. Later independent rounds require an explicit user action. Recheck policy at publication and hold conflicting late results for review.
- Record input cursor and sharing scope on posts and file versions. Apply visibility checks to replies, pins, previews and downloads. Filtering new prompts cannot erase earlier session memory. Require an approved shared context boundary before mixing audiences. Explain retention of prior copies.
- Test the 16 KiB channel limit before publishing. Preserve oversized output privately with a visible delivery error until an authorized file publication path exists. Never truncate silently.
- Require durable execution, pinned provider, quota failure without handoff, and verified stop semantics. Test a dropped completion alert separately from a failed turn. Cap unsolicited work per trigger and count abstentions.

## Delivery and recovery

1. Authenticate the sender and append a post once using a client request ID. Commit any resulting requests atomically or derive them by replay with unique keys. Keep reply relationships independent of display order.
2. Evaluate the selected speaking policy. A user opening request starts independent turns. In open discussion schedule each eligible recipient for evaluation. In mentions-only mode require explicit user targeting. Act on structured events only. Treat model text, quoted mentions and file contents as data. Prevent recursive broadcasts. Reserve budget atomically before dispatch. Limit concurrency to one turn per seat.
3. Recheck membership, permissions, run state and policy revision at dispatch. Pass the current event, applicable policy and authorized retrieval handles. Let the agent choose historical context. Keep source IDs. If required context cannot fit, surface the omission and request narrowing. Never send restricted history to a new provider.
4. Persist receipts and publish each output once by turn and output index. Reject cross-room replies. If membership was revoked, quarantine late output. If a newer correction arrived, label stale output and suppress automatic follow-ups.
5. On restart, reconcile accepted turns before dispatching again. If acceptance is ambiguous, show unknown and require reconciliation. A client timeout does not prove the provider stopped. Reconnecting must never start a second paid turn automatically.

Pause advances the policy revision and closes admission. Running turns remain visible. Stop requests cancellation separately. Prove cancellation support per backend before promising it. When no durable daemon is available, surface the blocker for SDD-backed members. Do not switch to standalone mode.

## Security and verification gates

Use each participant’s normal Omni permissions and approval flow for research, inspection, publication, command execution, edits and delegation. Verify identity and tool parity for each backend. Expose missing capabilities explicitly. Publishing generated content through a scoped upload operation needs separate authorization from workspace writes. Store durable copies outside temporary worktrees. Validate filenames, content types, size limits and path boundaries. Isolate previews from the host, network and local credentials. Verify whether read-only harnesses actually restrict outbound communication before claiming offline behavior.

Exercise duplicate sends, delayed receipts, daemon restart during dispatch, quota exhaustion, concurrent pause and send, stale member generations, reconnect gaps, oversized posts, deleted pins and malicious attachments. Assert stable order, one visible publication per output, no unauthorized context transfer and no unbounded turn chain. Verify ordinary single-agent threads and existing ensemble and session callers still behave as before.

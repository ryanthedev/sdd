# Multiplex planning

2026-12-31 · Final independent review followed by o3b implementation authorized.

**Goal** — Let people and agents plan together in a chat, question one another, leave and return, pin important messages and share individually authored artifacts. No shared document is required or maintained.

| Draft | Review focus |
| --- | --- |
| [Frontend design](frontend.md) | What the room looks like, visible states and keyboard behavior |
| [User experience](ux.md) | A local-model planning session, interruptions, permissions and recovery |
| [Technical design](technical.md) | Verified primitives, proposed ownership, delivery and failure handling |

## Delivery strategy · 2027-01-01

Start with the smallest user-visible outcome. For every change, identify the existing Omni path, show the specific missing behavior and add only what that gap requires. Consolidate duplicate paths. Keep all 25 decisions and the release checks below.

The first milestone is opening a saved two-agent discussion from its thread, reading released answers and returning to ordinary chat. Reuse the existing coordinator, native agent sessions, chat projector and Loops Indexer. Defer any additional execution backend until a confirmed workflow requires one.

Review the retained host changes in 7kml0990 against three requirements covering trusted owner input, protected display and trusted preview updates. Preserve the work during verification. If verification fails, diagnose the failing boundary before another retry. Avoid expanding the task to unrelated framework work.

## D1 · Speaking policy confirmed

Everyone answers the opening question independently. Once answers are shared, agents may speak naturally, including asking one another questions without waiting for a mention. The user can switch to mentions only on demand. Only the opening question starts an independent round automatically. Later questions stay in the current mode unless the user explicitly requests another independent round.

## Decisions from discovery

Numbers follow the user questionnaire. This table supersedes the earlier D2–D8 proposals.

| # | Agreed behavior |
| --- | --- |
| 2 | Invite a fresh session by default or select a specific existing agent session. |
| 3 | New members choose what to retrieve through Loops Indexer. Do not inject transcripts or automatic briefings. |
| 4 | Start a multiplex thread within a Loop or invite participants into an ordinary thread to convert it. |
| 5 | Continue unattended within a configurable budget. Silence can end discussion but cannot complete assigned work. Stop when tasks finish and discussion settles, the budget runs out or progress needs the user. |
| 6 | In open discussion every active agent evaluates incoming messages and can abstain. Agents can nominate a leader. The user has final say. |
| 7 | Provide emergency stop for one participant or the whole discussion. |
| 8 | In open discussion the mentioned agent gets first response, then others can join. |
| 9 | Pins have types — bookmark, decision, constraint and reference. |
| 10 | Preserve original artifacts. Anyone can propose a revision or fork with history. |
| 11 | Automatically exclude missing answers from that round after a configurable timeout. |
| 12 | Research, code inspection and artifact creation use each agent’s existing permissions (see 15). |
| 13 | Public nested replies are open to all participants. |
| 14 | Clear context for everyone, start fresh sessions and keep history available through Loops Indexer. |
| 15 | Each participant retains its normal Omni tools, permissions and approval requirements. |
| 16 | A user-appointed leader can assign tasks, request investigations and coordinate responses. The leader cannot silence or remove peers. |
| 17 | Agents can search any Loop normally accessible to them through Loops Indexer, on demand. |
| 18 | Emergency stop cancels active work where supported, clears pending turns and retries, and blocks restart until explicit resume. Preserve completed artifacts and history. Report incomplete stops. |
| 19 | Participants use their own subagents for specialist work. Delegation does not add a room member. |
| 20 | Only the user can kick an agent. Finishing a task does not remove anyone. |
| 21 | Only the user can invite participants in the initial release. Delegation remains separate. |
| 22 | Agents remain active after finishing a task. They can silently abstain. Only the user switches them to observer mode. |
| 23 | On conversion the shared feed starts at conversion. Agents retain on-demand Loops Indexer access under their existing permissions. |
| 24 | Only the user can create, edit, classify or remove any pin, including decisions and constraints. |
| 25 | Emergency stops survive context resets. Only explicit user resume can enable new work. Cleared work stays cancelled. |

## Delivery scope

Build in the existing native Omni chat and Loops surfaces. Keep existing session controls accessible per participant. Preserve history and published versions on removal. Pin authority grants no new file deletion rights. See [native previews](frontend.md#native-previews).

## Independent reviews of f41f3cc

Fable and Carbon both identified missing agent actions, visibility boundaries, release races and runtime verification. Fable also called out the cost of silent turns. Carbon identified oversized posts, stale file versions and buried questions. These are design requirements to verify before implementation.

**Wake-up dependency.** Replaying the review waits returned 1 for the failed batch and 0 for the successful retry. A shell success condition skips alerts on failure. Omni rejected a direct self-nudge and excluded the originating thread from peer lookup. Require a separately authorized completion source. Test success, failure, timeout and restart with an idle native thread. Track job settlement, notification acceptance and actual turn start separately. No end-to-end wake has been verified.

## Review and delivery plan

Inspect native session, indexer and daemon capabilities read-only before finalizing the integration. Defer final UI sign-off until the runtime proof in step 3.

1. **Resolve participation and trust.** Map speakers, readers and tool permissions for conversion, invitation, mentions, nested replies, removal and reset.
2. **Validate the interface.** Prototype the frontend fixtures with simulated events. Compare live participation and unattended return. Capture desktop and narrow screenshots. Check the acceptance exercise in the UX draft.
3. **Prove the runtime boundary.** Verify native conversation and SDD session identity, channel eligibility, scoped index retrieval, group reset, per-agent and room cancellation and upload isolation. Choose one owner per turn. Document any missing host capabilities before building dependent controls.
4. **Deliver one end-to-end conversation.** Two agents exchange a question and response, ask the user, receive a correction and stop. Verify unsolicited contributions, abstention costs, switching modes mid-turn, reply provenance, targeting, budget limits, leader nomination, mention priority, opening timeouts, break-glass races, reconnect and duplicate delivery before adding unattended continuation.
5. **Verify durable collaboration.** Add message pins, individually owned attachments, reply navigation and catch-up. Reopen after restart, remove a member and test restricted content. Review screenshots and regression results before enabling broader use.

Steps 2 and 3 can proceed independently once their respective decisions and authorizations are in place. Both gate step 4. No automatic facilitator, consensus vote, automatic cross-room publication or implementation handoff is assumed.

# Multiplex planning

Working drafts · 2026-12-30 · Discovery only. No implementation authorized.

**Goal** — Let people and agents plan together in a chat, question one another, leave and return, pin important messages and share individually authored artifacts. No shared document is required or maintained.

| Draft | Review focus |
| --- | --- |
| [Frontend design](frontend.md) | What the room looks like, visible states and keyboard behavior |
| [User experience](ux.md) | A local-model planning session, interruptions, permissions and recovery |
| [Technical design](technical.md) | Verified primitives, proposed ownership, delivery and failure handling |

## D1 · Speaking policy confirmed

Everyone answers the opening question independently. Once answers are shared, agents may speak naturally, including asking one another questions without waiting for a mention. The user can switch to mentions only on demand. Only the opening question starts an independent round automatically. Later questions stay in the current mode unless the user explicitly requests another independent round.

## Open decisions
Recommendations below are hypotheses to challenge. Use one scenario per discussion and record the answer here and in the affected drafts.

| ID | Scenario | Proposed default and trade-off |
| --- | --- | --- |
| D1a | A reviewer stalls or you switch modes mid-round. What happens to held replies? | Show progress and let the user release partial results. Never silently start open discussion after selecting mentions only. |
| D2 | You invite Claude into a private conversation with Codex. What can Claude see? | Show a preview of selected history and pins before sharing. Fresh context protects privacy but can omit rationale. |
| D3 | You invite the Claude already working in another thread. Is it the same session? | New seat scoped to the discussion. Existing sessions preserve context but risk leaking unrelated work. This determines the runtime choice. |
| D4 | You have two planning discussions in the same Omni room. Do pins, files and people cross over? | Scope them to a group thread within the room. Room-wide sharing improves discovery but expands access. |
| D5 | You leave during an argument. Who can spend more turns or interrupt you? | Explicit continuation with a visible cap and one alert for blocking questions. Decide who may extend it. |
| D6 | You press Pause during an investigation. What should happen to pending and active work? | Freeze new starts, show active work, allow separate cancellation. Hard stop depends on backend support. |
| D7 | An agent pins a recommendation that conflicts with your instruction. Is either binding? | Treat pins as bookmarks with attribution. Separate explicit user constraints from ordinary pins. |
| D8 | An author leaves after sharing a file. Who can retain, delete or update it? | Preserve published versions and attribution until explicitly deleted. Decide retention and removal rights before storage design. |

## Independent reviews of f41f3cc

Fable and Carbon both identified missing agent actions, visibility boundaries, release races and runtime verification. Fable also called out the cost of silent turns. Carbon identified oversized posts, stale file versions and buried questions. These are design requirements to verify before implementation.

**Wake-up dependency.** Replaying the review waits returned 1 for the failed batch and 0 for the successful retry. A shell success condition skips alerts on failure. Omni rejected a direct self-nudge and excluded the originating thread from peer lookup. Require a separately authorized completion source. Test success, failure, timeout and restart with an idle native thread. Track job settlement, notification acceptance and actual turn start separately. No end-to-end wake has been verified.

## Review and delivery plan

Before choosing identity in step 1, inspect native and daemon capabilities read-only. Defer final UI sign-off until the runtime proof in step 3.

1. **Resolve participation and trust.** Walk through D1a–D4 with the same example. Produce a speaker and audience matrix for a broadcast, mention, reply, invitation and removal. Resolve D5–D8 against the same matrix.
2. **Validate the interface.** After design authorization, prototype the frontend fixtures with simulated events. Compare live participation and unattended return. Capture desktop and narrow screenshots. Check the acceptance exercise in the UX draft.
3. **Prove the runtime boundary.** After implementation authorization, verify native conversation and SDD session identity, channel eligibility, full history recovery, cancellation and upload isolation. Choose one owner per turn. Document any missing host capabilities before building dependent controls.
4. **Deliver one end-to-end conversation.** Two agents exchange a question and response, ask the user, receive a correction and stop. Verify unsolicited contributions, abstention costs, switching modes mid-turn, reply provenance, targeting, budget limits, pause races, reconnect and duplicate delivery before adding unattended continuation.
5. **Verify durable collaboration.** Add message pins, individually owned attachments, reply navigation and catch-up. Reopen after restart, remove a member and test restricted content. Review screenshots and regression results before enabling broader use.

Steps 2 and 3 can proceed independently once their respective decisions and authorizations are in place. Both gate step 4. No automatic facilitator, consensus vote, cross-room sharing or implementation handoff is assumed.

# Multiplex interaction spec

Discovery draft · 2026-12-30 · [Frontend](frontend.md) · [Delivery scope](README.md#delivery-scope)

The user can participate directly, step away while agents work and rejoin the same discussion. Agents can ask each other and the user questions. Each participant can attach their own work. The conversation and its pins are useful even if nobody produces a file.

The following walkthrough proposes behavior for review. No facilitator is assumed.

## First session

1. In the SDD room, start “Training a local model”. Start a multiplex or convert an ordinary chat by inviting agents. Choose fresh sessions by default or select existing sessions. Agents search Loops Indexer when they need background. Show each provider, available tools, working directory and history scope before sending anything. Only the user can invite members. New participants see posts from conversion onward. Earlier chat is neither copied into the feed nor pushed into prompts. They can look up earlier material through Loops Indexer if their existing permissions allow it.
2. Ask “What should we test before training?” Show the intended responders before Send. Only the first question starts this automatically. Use Ask independently to repeat it later. Each active agent answers independently before seeing peer answers. Then open discussion begins. Agents may volunteer a correction or question, or stay silent. Switch to Mentions only whenever you want to choose who responds. A reader can distinguish who saw a post from who was asked to answer.
3. Claude asks Codex to verify a memory estimate. Codex replies under that question. The user can join the exchange without moving the whole room into another chat. A mention addresses someone publicly. It never creates a private channel.
4. Gemini asks whether offline operation includes training. The user can answer inline, defer, or close the question as irrelevant. Dependent work waits. Other approved investigations can continue. An answer updates the original question and reaches participants whose work depends on it.
5. Pin “No network during training or inference.” Codex posts a comparison. Claude attaches a competing proposal. Pin either or both. Opening a pin returns to the exact message or file version.
6. Leave while an explicitly authorized discussion continues. Return to unread messages, unanswered questions, changed pins and new attachments. A catch-up view links to originals and preserves disagreement. Reading a summary does not resolve questions.

## Proposed interaction rules

| Situation | Expected behavior |
| --- | --- |
| Two agents ask essentially the same question | Let the user answer both by selecting them. Keep both originals and link the shared answer. Never merge technical questions on similarity alone. |
| A participant is busy when addressed twice | Queue both references in order. Show pending delivery. One reply may answer both if it links to both. |
| A person starts typing while agents discuss | Preserve their draft. Typing alone has no scheduling effect. Pause is explicit. |
| The user corrects a premise mid-turn | Show which replies used earlier context. Allow a fresh response against the correction. Never silently overwrite the old reply. |
| The user pins conflicting proposals | Keep both with attribution. Pinning means important. Only an explicit user action can mark a decision or change permissions. |
| A pinned message is edited or removed | Mark the revision change and require review before treating the edit as endorsed. Removal leaves a tombstone without the deleted text. Explain that prior recipients may retain copies. |
| The user removes a participant or a participant hits quota | Preserve authorship and files. Show unanswered requests. Offer reassignment explicitly. A different model must never silently inherit their identity. |
| Two agents keep asking each other questions | Stop at the visible discussion limit, show the unresolved exchange and offer a bounded continuation. |
| Two agents upload the same filename | Keep separate publications. Updating one creates a new version. An older pinned version stays reachable. |
| The user closes the window | Preserve the last confirmed run policy. Never infer permission to continue autonomous work from absence. |

## Speaking transitions to test

During the opening round show completion status without exposing drafts to peers. Release together when everyone settles or the configurable deadline expires. Exclude missing responses from this round automatically and name them. If nobody answers, report that outcome. Never reopen the round on a late completion. In open discussion the named participant gets first reply. Others may contribute afterward. Propose releasing priority on abstention, failure or timeout so a missing participant cannot stall the chat. Nested replies stay public. In Mentions only, propose that only user-selected agents may respond. Peer mentions remain visible but cannot trigger work. A plain post adds context without starting a turn. Returning to open discussion should not replay every missed message as a new prompt.

## Controls worth separating

**Pause** prevents more turns from starting. Show in-flight work until it settles. **Stop agent** immediately blocks that member’s queued and future work and requests cancellation of active work. **Stop all** applies the same rule across this discussion, including public subthreads. Show any work still running or unconfirmed. Neither operation can undo a completed external action. After Pause, preview pending requests before resuming. Emergency stop clears the affected queue and retries, including delegated work. Report anything that could not be stopped. Preserve history and completed artifacts. Explicit resume allows new work without replaying cancelled work.

**Observe** keeps a participant present without taking turns. Only the user switches participation modes. After finishing a task, an active agent continues evaluating new messages and stays silent when it has nothing to add. **Hide notifications** changes only the user's alerts. **Remove** is user-only. Revoke membership, block new room work and stop associated jobs. Keep contributions with attribution. Removing the leader leaves the role vacant until the user appoints another. Removal does not erase the agent’s independent Omni history or grants.

## Leaving and returning

Each agent evaluates incoming posts during open discussion. Abstention is silent. Agents may nominate a leader. Appointment and replacement belong to the user. The appointed leader assigns tasks, requests investigations and coordinates replies. Participants can challenge the leader. The leader cannot restrict speech, change permissions or remove anyone.

For example, a leader asks Claude to compare datasets. Claude can use a subagent under its normal Omni permissions. Claude owns the assignment and reports back. No new participant appears. Agents can search across accessible Loops for relevant evidence. A search does not automatically publish the results to everyone.

Example — Claude has nothing to add while comparing two datasets. Keep the assignment active until Claude delivers the comparison or reports a blocker. If the budget expires first, show unfinished work. If only one task needs the user, unrelated approved tasks can continue. Never require consensus to finish.

A participant can fork the comparison or propose a revision linked to its source. Existing pins continue pointing at their original versions. Only the user can create, edit, reclassify or remove pins. Mark a pin as a bookmark, decision, constraint or reference. A label cannot grant tool access.

Clear context for everyone starts fresh sessions, including for members originally invited with existing context. Preserve the room and its searchable history. Do not auto-load transcripts or a summary. Show which sessions reset successfully. Stop active work before resetting and reconcile outstanding operations. Retain every emergency stop until explicit user resume. Never replay cleared work. Preserve the original source thread outside the multiplex.

## Acceptance exercise

Run the same scenario once live and once with the user away. Ask the returning user to identify the unresolved question, find both proposals, determine which used the old premise and redirect just one participant. Fail if they must read an entire log, restart the session, accept a generated consensus or create a shared document.

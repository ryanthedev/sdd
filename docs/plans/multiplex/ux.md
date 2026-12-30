# Multiplex interaction spec

Discovery draft · 2026-12-30 · [Frontend](frontend.md) · [Open decisions](README.md#open-decisions)

The user can participate directly, step away while agents work and rejoin the same discussion. Agents can ask each other and the user questions. Each participant can attach their own work. The conversation and its pins are useful even if nobody produces a file.

The following walkthrough proposes behavior for review. No facilitator is assumed.

## First session

1. In the SDD room, start “Training a local model”. Invite two agents and choose what context to share. Show each provider, available tools, working directory and history scope before sending anything. An existing private conversation stays private unless explicitly shared.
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
| Someone pins conflicting proposals | Keep both with attribution. Pinning means important. Only an explicit user action can mark a decision or change permissions. |
| A pinned message is edited or removed | Mark the revision change and require review before treating the edit as endorsed. Removal leaves a tombstone without the deleted text. Explain that prior recipients may retain copies. |
| A participant leaves or hits quota | Preserve authorship and files. Show unanswered requests. Offer reassignment explicitly. A different model must never silently inherit their identity. |
| Two agents keep asking each other questions | Stop at the visible discussion limit, show the unresolved exchange and offer a bounded continuation. |
| Two agents upload the same filename | Keep separate publications. Updating one creates a new version. An older pinned version stays reachable. |
| The user closes the window | Preserve the last confirmed run policy. Never infer permission to continue autonomous work from absence. |

## Speaking transitions to test

During the opening round show completion status without exposing drafts to peers. Share the completed answers together. In open discussion a mention requests a response without making the conversation private. In Mentions only, propose that only user-selected agents may respond. Peer mentions remain visible but cannot trigger work. A plain post adds context without starting a turn. Returning to open discussion should not replay every missed message as a new prompt.

## Controls worth separating

**Pause** prevents more turns from starting. Show in-flight work until it settles. **Stop active work** requests cancellation and reports each outcome. Neither operation can undo a completed external action. Resume should preview pending requests and let the user discard obsolete ones.

**Observe** lets a member remain present without taking turns. **Hide notifications** changes only the user's alerts. **Remove** revokes future delivery and dispatch. Decide separately if and how a returning member regains context.

## Acceptance exercise

Run the same scenario once live and once with the user away. Ask the returning user to identify the unresolved question, find both proposals, determine which used the old premise and redirect just one participant. Fail if they must read an entire log, restart the session, accept a generated consensus or create a shared document.

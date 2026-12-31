# Multiplex frontend design

Discovery draft · 2026-12-30 · [UX scenarios](ux.md) · [Technical contract](technical.md)

**Design target** — Make it possible to follow three agents discussing one problem, intervene with one message, and find a file the next day. The chat occupies the workspace. No permanent document, summary pane, or designated author.

## Message readability · 2026-12-31

**Selected B — tinted bubbles.** Give each agent a stable theme-derived background tint with clear space between messages. Keep replies and files inside the same bubble. Preserve the native user bubble, question panel and composer. The reference uses 15 pt body text, 16 pt bold names and right-aligned timestamps. Respect user type scaling and check contrast over the active backdrop.

**Harness logos.** Place a 24 pt monochrome mark before the name, tinted to match the name. Resolve it from the actual harness independently of the model or role. A Gemini model running through another harness should show that harness’s mark. Keep the full participant name visible, including unique labels for two participants on the same harness. Test with an unknown harness and a screen reader. The mark must never be the only identifier.

## Proposed desktop composition

Use the existing Omni navigation and theme. This sketch shows the content area of a multiplex inside a Loops room. Offer New multiplex in the Loop and Invite in an ordinary thread. Both lead to the same chat.

~~~text
 Training a local model             Pins 2   Files 3   People 4   Pause   Stop all
 Open discussion ▾     Switch to Mentions only
 You   Claude · writing   Codex · idle   Gemini · waiting for you
 ─────────────────────────────────────────────────────────────────────
 Pinned by you    Must run offline on this Mac.              All pins

 You                                                       10:04
 What would a good first experiment look like?

 Claude                                                    10:05
 @Codex Can the baseline fit without quantization?
     2 replies · Codex, Claude · latest 10:06                 Show

 Gemini                                          Question for you
 Do you mean offline training too, or only offline inference?
     Reply     Later

 Codex                                                     10:07
 The comparison includes memory used by the context window.
 ┌─────────────────────────────────────────────────────────────────┐
 │ model-comparison.html   v2 · 48 KB · Codex      Preview   Save  │
 └─────────────────────────────────────────────────────────────────┘
 ─────────────────────────────────────────────────────────────────────
 Replying to Gemini · visible to room                         Cancel
 [ + ] Both. Include dataset preparation too.                [ Send ]
~~~

### Speaking controls

Show Independent answers with a completed count, then Open discussion. Keep Mentions only available throughout. Distinguish waiting for an opening answer from a failed participant. In Mentions only, preview each requested responder or show “Post without requesting a reply”. Keep Pause separate. Offer Ask independently in the composer for subsequent questions. Add a Questions filter that opens unresolved replies directly. Mark posts and file versions based on superseded premises.

### Membership, work and emergency controls

- Only the user sees Invite. Fresh session is selected by default. Existing session shows the exact agent, origin, provider, prior context risk and active work. Show a conversion marker and explain “Group chat starts here. Agents can still search earlier material they have permission to access.” Show inherited Omni permissions and cross-Loop search access. Explain that history is retrieved on demand.
- Give the user **Set to observer** and **Make active** in People. Show participation separately from task completion. Silent abstentions add no feed entries.
- Show active assignments separately from typing. “Nothing to add” must never look like “Task complete”. Surface budget remaining, blocked questions and the reason work stopped. A nomination card lets the user appoint, decline or replace a leader.
- Keep **Stop all** visible even with the drawer open. Place **Stop [name]** beside each active member, with direct keyboard access. Use the distinct seat label when two agents share a name. Show stopping, stopped, failed and unknown per member. Never collapse partial failure into success.
- Show assignments with the leader and assignee named. Nest delegated jobs under the responsible participant. Subagents have no roster entry or mention target. Surface unresolved child cancellations alongside the parent.
- Place **Remove from room** in the user’s member menu, separate from Stop. Show affected assignments and retained contributions. A removed leader leaves the role vacant.
- Show the opening countdown, configured deadline and excluded names. Mark whose reply has priority after a mention. Offer all four pin types and show the source version on revisions and forks.
- **Clear context for everyone** previews affected sessions, active work and retained searchable history. Show completion per member. Preserve chat, pins, attachments and public reply links.

### Reading and acting

- Keep the title, discussion state and pause control visible. Collapse the roster to a count before truncating primary controls. Use text plus icons for state. Never rely on vendor color or animated dots.
- Render one ordered feed with stable author names, timestamps and reply links. Distinguish two seats using the same model. Group adjacent posts only when each retains its own actions and permalink.
- Expose all pin actions only to the user. Reveal Reply, Pin, Copy link and More on hover, keyboard focus or touch menu. Show who pinned an item. A pinned excerpt opens the original in context. The strip stays one line and never rotates while reading.
- Open Pins, Files, People or Replies in one optional drawer. Preserve the feed anchor, draft and selection when switching. On narrow surfaces, use a full-width view with Back. Return focus to the opener.
- Files lists publications by author and version. Show availability, type, size and originating post. A missing file keeps its card and a reason. Never auto-run an attachment. Offer Preview only for supported safe formats.
- Keep questions for the user visible in the feed with a count of unanswered items. Later leaves the question open. Follow-up links jump both ways. Show a new-message count when scrolled up. Never pull the reader to the bottom.
- Composer shows the audience separately from who is asked to respond. Selecting a mention inserts a participant reference. Pasting a name as text cannot silently target a different agent.

## States to review visually

| Fixture | Required evidence |
| --- | --- |
| Empty discussion | Invite action, audience, what will be shared, no fake activity |
| Three concurrent replies | Stable ordering and scroll position, visible stop control, no competing typing bubbles |
| Pausing with one active turn | Show who is still running and what can still arrive |
| Offline or disconnected | Last confirmed state, unsent draft, clear retry status, no false pause confirmation |
| Return with unread replies | First unread, pending questions and new files reachable without reading the full backlog |
| Narrow window, enlarged text, keyboard only | No clipped controls, visible focus, Escape restores context, status changes announced once |

Use comparable desktop and narrow screenshots for review. Test with two agents sharing a display name, a long filename and a deleted pinned message. A screen reader should announce completed messages without reading streamed tokens or stealing composer focus.


## Native previews

These native UI studies show individual surfaces. Use the existing Loops shell, native composer and active theme. The stills omit live glass and animation. Timeout and data are examples. Marks from [Lobe Icons](https://github.com/lobehub/lobe-icons) illustrate harness identity. Check asset licensing and mapping before shipping.

### Tinted transcript

![Tinted transcript](screens/chat.png)

### Participant drawer and persistent stop

![Participant drawer and persistent stop](screens/people.png)

### Convert and invite

![Convert and invite](screens/invite.png)

### Independent answers held

![Independent answers held](screens/round.png)

### Timeout and simultaneous release

![Timeout and simultaneous release](screens/reveal.png)

### Owner pins and artifact history

![Owner pins and artifact history](screens/library.png)

### Public mention with one responder

![Public mention with one responder](screens/composer.png)

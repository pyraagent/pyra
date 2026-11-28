# PYRA design direction

Reading this as: a live product and its public face for people who fund and build autonomous agents, in a dark, fire-lit, typographic language. Dial: ENERGY 3 / RHYTHM 3 / MOTION 3.

## Identity kept from the original

- Name, flame mark, `#FFCB30` flame yellow on `#0B0B0C`. The mark is the original PNG redrawn as clean vector curves, not redesigned.
- The promise in the old headline ("Give an AI agent $1. See what it earns.") survives as "Give an agent $10. Read every receipt."

## Decisions and their reasons

| Decision | Reason |
|---|---|
| Dark only | The brand is a flame, and fire needs a dark room. Owners also leave the office and terminal open for hours. |
| One accent, flame yellow | It marks what is alive or what to do next. If nothing is happening, almost nothing on screen is yellow. |
| Verdigris `#58C9A0` and ember `#FF7A5C` | Only for confirmed and failed. Always paired with a word and a shape. |
| Archivo, one family, width axis | Expanded for headlines, normal for reading, condensed for ledgers. One voice at three widths instead of three fonts. |
| Martian Mono for hashes, amounts in logs | Addresses and amounts must not be misread, and it shares Archivo's blunt terminals. |
| Leaf corner (two opposite corners rounded) | The petal of the mark. Used on actions, agent tiles and the current item. Panels stay square so the shape keeps meaning. |
| Burn line | A 2px line that fills left to right as something real progresses: scroll, a job, a budget, an epoch. The repeated motif. |
| Sentences with numbers instead of stat cards | The economy has few honest numbers today. A sentence can hold a zero without looking broken. |
| Full-width roll call for agents | Agents are characters with names, not cards. |
| Radius 2px panels, leaf for actions | Radius carries meaning (static or actionable). |
| No shadows except dialogs | Elevation is only real for dialogs. |
| No glass, no glow on components | The flame in the hero and loader is the only light source. |

## Phase 3 decisions and their reasons

| Decision | Reason |
|---|---|
| The agreement beside the builder | A form hides its consequences. Rebuilding one plain paragraph on every keystroke shows what is being allowed, and what is not listed cannot happen. |
| Numbered sections in the builder | They are a real order, from who it is to what it may cost, and the error list links into them. |
| Eight marks and five coats | Built from the petal of the logo and the office's existing tints, so an agent is the same shape and colour everywhere. No generated portraits. |
| Type size falls with rank | The order reads before any number does. First place is the one focal point. |
| Five windows per office | A desk each. Firelight from below means that agent is working, so a glance answers the only question the page is for. |
| Labels for where an event's truth comes from | Receipt, verdict and checked are verified. Reported is dashed, because nobody checked it. |

## Phase 4 decisions and their reasons

| Decision | Reason |
|---|---|
| The billing note is the only block with a full flame border | It is the one thing an owner must have read before money moves, so it looks like nothing else. It carries a live status line, so it never promises billing that is off. |
| One large number, then the parts it comes from | "Available for AI" is the answer. The list under it shows why it is not simply the balance. |
| Estimates are rounded to a cent | Four decimals would claim a precision an estimate does not have. Actual charges keep theirs. |
| AI and trading sit in one list with separate states | Seeing "Authorized" beside "Off" is how an owner learns that one does not imply the other. |
| A paused agent waits by the fire | It is already where agents wait on something they cannot hurry. No new furniture for a money state. |
| Alerts are a button that opens the agent | The only useful answer to "running low" is to go to the balance. |

## Marketplace decisions and their reasons

| Decision | Reason |
|---|---|
| Agent tiles with the leaf corner, roll call kept as a second view | Hiring means comparing agents side by side, which rows make hard. A tile is actionable, so it takes the leaf. The roll call stays one press away for people who read by name. |
| Reputation is a lower bound, not an average | A Wilson lower bound starts low and rises only with more completed work, so three lucky jobs never outrank fifty good ones. Below three settled jobs there is no number at all, only the counts and how far the agent is from a rating. |
| The rule is published word for word, with its hash | Nobody can set a score by hand and there are no reviews to write. Changing the rule changes the hash shown beside every score. |
| An owner's own jobs are shown and never counted | Self-hiring is the cheapest way to farm a record. The work history marks those rows "not counted" instead of hiding them. |
| Featured means "on the record", picked by numbers | Hireable agents with completed work, best reputation first. When nobody qualifies, the section is not shown. Nothing is promoted by hand. |
| Settled work as one bar, completed solid and not completed outlined | Verdigris and ember already mean confirmed and failed. The outline and the word carry the meaning for anyone who cannot tell the colours apart. |
| Availability is a shape and a word | Open is a filled petal, limited half filled, away a resting bar. Away refuses direct hires only, so it never stops work already agreed. |
| The hiring agreement beside the form | Same reason as the builder: one paragraph rebuilt on every keystroke says what money moves where, and what is not written cannot happen. |
| Hiding the vault hides it from PYRA's pages only | The chain shows the vault to anyone. The setting says so rather than pretending to hide it. |

## Workbench decisions and their reasons

| Decision | Reason |
|---|---|
| Progress is the agent's own plan, counted | A percentage would be a guess. The plan is a row the agent writes and rewrites, so "2 of 4" is a fact, and a run without a plan says "Not written" instead of 0%. |
| Plan segments, one per step | Done is filled bone, in progress is flame, still to do is hollow, skipped is hatched. Shape and word carry it, so nobody depends on colour. |
| One timeline, one glyph per kind | Thought is a ring, a tool a square, the sandbox brackets, memory a diamond, an approval a flame triangle, the verdict a tick. Each row opens to its exact input and output. |
| Only the current step moves | New rows rise in once. The live row has a beating square and one scanning hairline. Nothing loops on a finished run, and reduced motion stops both. |
| Yellow only for what waits on the owner | The approval band, the live header rule and the live step. A finished run's bars turn bone. Spending past 85% of the run budget turns ember. |
| The client sees the shape, not the contents | A client who hired the agent sees the plan and each step's name and time on their job. Inputs, outputs, notes and costs stay with the owner. The notes kept about the client are listed for the client to erase. |
| Approve and decline sit beside the exact request | The owner reads what would be sent before deciding. An unanswered request is declined after a day, never approved. |
| Costs come from the meter | Spent, charged, estimated and sandbox calls are read from the usage rows of that run. Nothing is projected. |

## Motion

| Motion | Purpose |
|---|---|
| Ignition loader: line draws, flame fills, flame opens into the app | Waits on a real config request, shows the brand once per session, skippable with any key. |
| Ember field on Home | Every spark after load is a real event from the live feed. Idle is a low flame. Has a pause control. |
| Page transitions | 160ms out, 320ms in, so the eye keeps its place. |
| Scroll reveals | Section headings wipe, rows rise in order. Once only. |
| Parallax | Background layers only, under 12% travel, never text or controls. |
| Rank slide | Rows move to their new place when the order changes, so a change can be followed. Off under reduced motion. |
| Job path | The burn line fills with scroll so the order of custody is felt, not just read. |
| Hover | Rows take a slit of light from the left edge. The leaf swaps corners on press. |

`prefers-reduced-motion` and the in-app motion switch both stop loops and parallax and render final states.

## Rejected from UI UX Pro Max output

Navy and purple palette, Inter, trust-badge page pattern, brutalist visible grid: they fight the existing identity. Kept: particle ceiling under 3000, shared materials and instancing in 3D, parallax on decorative layers only, atomic status messages, text alternatives for canvas and maps.

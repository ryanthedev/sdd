# Pictures by API key: which model, and how to ask

For the `image-api` adapter (Vercel AI Gateway, metered). Read this before the first picture of a job.

Evidence labels: **ours** = one run each on 2026-12-24, a wide cartoon scene, so a strong hint and not a law; **official** = the maker's docs; **reported** = other people's tests, often by companies selling access.

## Pick the model by job

| Job | First choice | Why |
|---|---|---|
| Rough 3D frame or sketch to finished picture | `nano-banana-3` | Objects stayed within 8 px of the frame at 2K and 4 px at 4K, on a 2048 px wide picture (ours) |
| Final picture, large | `nano-banana-3`, `resolution: "4K"` | 6122x2624 with real extra detail, layout kept (ours) |
| Change or remove one thing | `seedream-5.5`, then `nano-banana-3` | Mean colour change outside the edit 0.3 and 1.7, against 2.8 for `gpt-image-2.6` (ours; the start picture was Seedream's own) |
| Try out looks | all three, one job each | They differ in taste; let the user choose |
| Same character in several pictures | `nano-banana-3` or `seedream-5.5` | Sources disagree. Pick one and keep it for the whole set |
| Exact 2048x864, or dense text | `gpt-image-2.6` | Takes any size in steps of 16. It slid most of our scene 20 to 32 px, so not for locked layouts (ours) |

Paid in our runs: `seedream-5.5` $0.028 to $0.051, `gpt-image-2.6` $0.040 to $0.049, `nano-banana-3` $0.061 to $0.076 at 2K and $0.143 at 4K. Each took 22 to 37 seconds.

## Run it

```
dispatch(adapter:"image-api", kind:"image", model:"nano-banana-3",
         prompt, images:["frame.png"], params:{aspect:"21:9", resolution:"2K"},
         outputPath:"/abs/out.png")
```

- **Several models:** dispatch one job per model in the same turn, each with its own `outputPath`, then wait on the batch.
- **Price first:** `dryRun: true` returns an estimate. The real cost is in the result and the ledger.
- **One request per job, no retries.** A failed job may still have been billed. Read the summary before sending it again.
- **No model takes a seed.** The same prompt gives a new picture every time. Keep every picture you may want; to enlarge one you like, send it back as an input.
- Look at every picture before calling it done, or show it to the user. The adapter checks that a file exists and its size, not what is in it.

## Shape

- `nano-banana-3` at `21:9` returns 7:3 (3061x1312 at 2K). For a 2048x864 frame: add 7 px above and below (2048x878), send it, scale the result to 2048 wide, cut 7 px off each edge. Always name the aspect; left out, one report got a square.
- `seedream-5.5` and `gpt-image-2.6` return exactly the `size` you ask for, as long as it is allowed (ours). A wrong size back means something went wrong: do not stretch it.
- For `seedream-5.5`, stay at the input's own size when the layout matters. The same request at 4096x1728 took its layout from the style picture instead of the frame (ours).

## Write the prompt

Plain sentences under short labels work as well as JSON (official, OpenAI). Say what is there, not what is missing.

1. **Give every input picture one job, and say what not to take from it.** "Image 1 fixes the camera, framing and placement. Image 2 shows only the line work and colouring."
2. **Say what each rough shape is**, by colour and place: "tall grey spikes behind: pale tooth-shaped mountains".
3. **Name the style by what can be seen:** medium, line weight and colour, flat or painted shading, five to seven colours with their share, light direction. Words such as "cinematic" or "highly detailed" add little.
4. **Ask for calm areas as objects:** "the left half is one plain dark teal wall", not "leave space".
5. **End with what must stay:** "Every object keeps the same position, size, silhouette and overlap. Same horizon and crop. Add no other objects, text or border."

### From a rough 3D frame

- Render at the size you will ask for, with a different middle tone per object, soft shadows and no pure white. Shapes the model cannot read stay as they are: our flat black eyelid bars came back as black bars.
- A complete picture as the style guide can drag its own layout along. Safer: a sheet of colour, line and texture samples cut from it (reported for Seedream 5.0 Pro, and matches what we saw on 5.5).
- Lay the result over the frame and check object by object, far things too.

## Change one thing and keep the rest

No model keeps the other pixels identical, with or without a mask. OpenAI says to paste the edit back into the original.

1. Start from the untouched master every time. Chains of edits darken the picture, soften faces, and on `nano-banana-3` can build up a grid pattern in dark flat areas (reported).
2. One change per request: "Remove the two people **and their shadows**. Fill the space with the ground and hills behind them. Change nothing else; same framing and crop." Without the shadows named, `gpt-image-2.6` left them in and also added a hill (ours).
3. Make a mask that covers the thing, its shadow and its glow, with a margin.
4. Line the result up with the master, match the colours, and paste only the masked area. Then every pixel outside is the original one.

## Keep a character the same

- Make one master: full body, neutral pose, even light, plain background. Then make side and back views from it.
- Make each new scene from the master, never from the last scene.
- Show the look with the picture and name what to keep ("face, hair, coat"). Repeat the drawing style in words every time; the figure can hold while the style drifts.

## Choosing between results

- Let the user pick the look. In one study, general vision models passed 40 to 70% of wrong pictures, so use automatic checks only to throw out clear failures: wrong size, moved objects, missing or extra things.
- Judge edits change by change with yes or no questions, not one score.

## Not in this adapter

- **Masks sent to the model, see-through backgrounds, layer splitting.** Not wired, because nobody here has checked that the gateway passes them on.
- **Layer splits do not add up to the original.** 6 to 15% of the pixels changed in a seller's test. Treat them as raw material for hidden areas.

## Originals only

Describe a style by its visible properties. Do not ask for a named show, film, character or living artist, or for a lookalike.

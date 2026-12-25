---
name: image-generation
description: >-
  Makes and edits photos, illustrations, paintings, cartoons and character art
  with the image models Nano Banana 3, Seedream 5.5 and GPT Image 2.6 (sdd
  `image-api` adapter): which model for which job, how to prompt each, exact
  sizes, prices and checks. Use when a picture has to be generated or repainted
  by a model: "make me a picture of", several looks to pick from, a rough 3D
  render or sketch turned into a finished picture, a person or object removed
  or changed while the rest stays identical, the same character in several
  pictures, or a picture that got dark, gritty or a grid pattern after many AI
  edits. Not for pictures that code draws or tools process: flow diagrams,
  charts and plots, UI mockups, icons, screenshots, resizing, cropping,
  compressing or converting files. Not for video, or for describing an existing
  picture.
---

# Image generation

This skill covers how to get what was asked for out of three image models. What the picture should look like is the user's call.

Evidence labels used in every file here:
- **ours**: our own paid test, one run per model on one wide cartoon scene (2026-12-24). A strong hint, not a law. Where it conflicts with a seller's claim, follow ours.
- **official**: the model maker's documentation.
- **reported**: other people's tests, often by companies that sell access.
- **untested**: sensible, but nobody has shown it.

## Pick the model by job

| Job | Use | Why |
|---|---|---|
| Rough 3D frame or sketch to finished picture, layout locked | `nano-banana-3` | Objects moved 0 to 8 px at 2K and 0 to 4 px at 4K, on a 2048 px wide scale (ours) |
| The same, cheaper or at an exact size | `seedream-5.5` at the frame's own size | Moved 1 to 9 px for about half the price (ours) |
| Largest final | `nano-banana-3`, `resolution: "4K"` | 6122x2624 at 21:9, layout kept (ours) |
| Change or remove one thing | `seedream-5.5`, then `nano-banana-3` | Mean colour change outside the edit 0.3 and 1.7, against 2.8 for `gpt-image-2.6` (ours; the start picture was Seedream's own, which may favour it) |
| Dense text, labels, posters | `gpt-image-2.6`, `quality: "high"` | The maker's advice for dense text (official). We have not compared the three |
| Same character in several pictures | `nano-banana-3` or `seedream-5.5`, one of them for the whole set | Sources disagree on which is better |
| The look is still open | all three, side by side | They render the same words differently |

Avoid `gpt-image-2.6` when positions must hold: it slid most of our scene 20 to 32 px (ours).

## Make the call

```
dispatch(adapter: "image-api", kind: "image", model: "nano-banana-3",
         prompt: "...", images: ["/abs/frame.png", "/abs/samples.png"],
         params: { aspect: "21:9", resolution: "2K" },
         outputPath: "/abs/out.png", dryRun: true)
```

| Model | `params` it takes | Default | Limits |
|---|---|---|---|
| `nano-banana-3` | `aspect`, `resolution` (`1K`, `2K`, `4K`) | 21:9, 2K | No exact pixel sizes. Its 21:9 is really 7:3 |
| `seedream-5.5` | `size` "WxH" | 2048x864 | 921,600 to 8,294,400 pixels, up to 16:1 |
| `gpt-image-2.6` | `size` "WxH", `quality` (`low`, `medium`, `high`) | 2048x864, high | 655,360 to 8,294,400 pixels, both edges divisible by 16, longest edge 3840, up to 3:1 |

- **Set the shape every time.** The defaults are very wide, so a square or portrait input sent without `aspect` or `size` comes back reshaped.
- **Up to 10 input pictures**, numbered in the order you send them. A param that belongs to another model is refused.
- **One job makes one picture, with no retry.** A failed job may still have been billed, so read its summary before sending it again.
- **There is no seed.** The same prompt gives a different picture each time. Keep every file you might want. To enlarge or refine a picture, send that picture back as an input.
- If `list_adapters` does not show `image-api`, say so and stop. Do not quietly switch to another image tool.

## Order of work

1. **Settle what must hold**: shape and size, what must not move, what must not change, and who picks the winner.
2. **Read the page for the model**, and the recipe if one fits (links below).
3. **Prepare the inputs.** Match the shape first; never let a model or a resize stretch it.
4. **Write the prompt** (next section).
5. **Price it.** Run the call with `dryRun: true`. For more than one job, tell the user the total before spending.
6. **Send.** Put independent jobs in the same turn, each with its own `outputPath`, then wait for them together.
7. **Check** (below). After two or three failures, rewrite the prompt or change model; the same prompt again is only another roll of the dice.

## Write the prompt

Plain sentences under short labels work as well as JSON (official, OpenAI).

1. **Give each input picture one job, and say what not to take from it.** "Image 1 fixes the camera, framing and placement. Image 2 shows only the surface and colour treatment; take no objects or layout from it."
2. **Name things by colour and place.** "The tall blue cylinder left of centre is a brushed steel coffee grinder."
3. **Describe a style by what can be seen**: medium, edges or line, shading, colours, light, surface texture. Mood words and "highly detailed" give the model little. Take each value from the user or their reference picture. Where neither says, leave it out, or fill it in and tell the user what you chose.
4. **Say what is in a place, not what is missing from it.** "The right third is bare plaster wall" holds better than "leave the right third empty", which invites filler (untested). Short exclusions such as "no text" are fine (official, Google).
5. **Give counts** for things that tend to multiply: "exactly one lamp, on the left".
6. **End with what must stay.** "Every object keeps its position, size, outline and overlap. Same camera and crop. Add no other objects, text or border."

**Originals only.** Work with original characters and worlds. Do not put the name of a show, film, game, studio, character or living artist in a prompt, and do not ask for a lookalike. If the user asks for one, say you won't copy it, then write a finished original style of your own in its place, ready to send. Do not ask what the show looks like and rebuild it from the answer; that is the same copy without the name.

## Check the result

The adapter proves that a file exists and how big it is. It says nothing about what is in the picture.

- **Look at it**, or show it to the user. For many pictures, ask `decide` yes or no questions about each one: "Are both people gone?", "Is there exactly one lamp?"
- **Layout jobs:** lay the result over the frame at 50% and compare object by object, far things included.
- **Edits:** ask change by change, not for one overall score. Then prove the rest is untouched with the script below.
- **Let the user pick between looks.** One general vision model accepted 40 to 70% of wrong pictures in a study (reported), so use automatic checks only to throw out clear failures.

### Keep every other pixel

No model leaves the other pixels alone, whatever the prompt says. Paste the edit back into the original:

```bash
uv run --with opencv-python-headless --with numpy --with scikit-image \
  python "${CLAUDE_SKILL_DIR}/scripts/edit_guard.py" BEFORE.png MODEL_OUTPUT.png MASK.png OUT.png
```

Run it; there is no need to read it. The mask is the size of BEFORE, white where change is allowed. The script lines the output up with BEFORE, matches the colours and pastes only the white area. It worked on three real edits, one per model: every pixel outside the mask was the original (ours). The full steps are in the recipes.

## All three side by side

Worth it when the look is open, the user asks to compare, or two models have failed at the job. Not worth it for a single edit or for a set that must match.

Send one job per model in one turn, with the same scene, at a cheap size: `nano-banana-3` at 1K, `seedream-5.5` at or under 2.6 megapixels, `gpt-image-2.6` at `quality: "low"`. Show all of them, labelled by model and price. The user picks. Then enlarge the pick: send it back as image 1 with the enlarging prompt on the nano-banana-3 page, not with its original prompt.

## Pictures from grok

xAI's `grok-imagine-image-2.0` is reached through another adapter. Nobody here has compared its pictures with the three above, so this skill has no advice on when to pick it. Use it when the user asks for it.

```
dispatch(adapter: "grok", kind: "image", prompt: "...", images: ["/abs/in.png"],
         params: { aspect_ratio: "16:9", resolution: "2k", quality: "medium" },
         outputPath: "/abs/out.jpg", dryRun: true)
```

- **Sizes:** `resolution` `1k` (default), `1.5k` or `2k`, and `aspect_ratio` from a fixed list (`1:1`, `16:9`, `21:9`, `9:16` and others). No exact pixel sizes. `quality` is `low`, `medium` or `auto`.
- **Inputs:** up to 5 pictures, which the prompt can name `<IMAGE_0>`, `<IMAGE_1>`.
- **Output:** JPEG. A `.png` path gets a converted copy.
- **Estimated price:** $0.04 to $0.06 at `low`, $0.06 to $0.08 at `medium`, plus $0.01 per input picture. It needs `XAI_API_KEY` and a `grok` budget block.

All parameters: [`docs/reference.md`](../../docs/reference.md#pictures-and-clips-from-xai-grok).

## Not possible through `image-api` yet

- **Sending a mask to the model.** Use the script above.
- **Transparent backgrounds.** A drawn checkerboard is not transparency.
- **Splitting a picture into layers.** In sellers' tests the layers added back up to a picture with 6 to 15% of its pixels changed.
- **8K, the makers' upscale modes, and GPT's `xhigh` and `max` quality.**

Tell the user when a job needs one of these.

## Pages

- `${CLAUDE_SKILL_DIR}/references/nano-banana-3.md`, `${CLAUDE_SKILL_DIR}/references/seedream-5.5.md`, `${CLAUDE_SKILL_DIR}/references/gpt-image-2.6.md`: wording, sizes, known faults and templates. Read the one you are about to use.
- `${CLAUDE_SKILL_DIR}/references/recipes.md`: rough frame to finished picture, change one thing, repair a chain of edits, same character, very wide or exact shapes, exploring looks.
- `${CLAUDE_SKILL_DIR}/references/prices.md`: dated prices and what our test measured.

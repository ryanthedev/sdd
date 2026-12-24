# gpt-image-2.6 (OpenAI, the "sunburst" version)

Exact sizes, dense text, and close following of a written brief. Weakest of the three at keeping things where they were.

## Sizes

- `size: "WxH"`: both edges divisible by 16, longest edge 3840, up to 3:1, 655,360 to 8,294,400 pixels (official). The output matched the request (ours).
- Valid: 1024x1024, 1536x1024, 1024x1536, 1536x864, 2048x864, 2048x1152, 2560x1440, 3072x1296, 3840x2160, 3840x1280.
- **Traps:** 1920x1080, 3840x1620 and 4096x1728 are all refused. For the exact shape of 2048x864, the largest valid size is 3072x1296. At 3840 wide, 3840x1616 is within 0.3% of that shape; 3840x1648 is close to 7:3.

## Quality against price

- `high` costs about 20% more than `medium`, so use `high` for anything you keep.
- `low` is half the price of `high` for the picture itself, but each input picture is billed on top at any quality. Use `low` for drafts with few or no inputs.
- Change size or quality one at a time when comparing. Figures are on the prices page.

## Wording

- Labelled sections in this order: scene, subject, details, constraints (official). Say what the picture is for: "product banner", "book cover".
- Edits: "Change only X", then what stays: geometry, layout, light, saturation, contrast, camera angle, surroundings (official).
- Text: quote it exactly, say where it goes, and add "no other text" (official).
- Style from a picture: name the one thing it gives, "its palette", "its texture" or "its medium", and describe the new subject separately (official).
- Camera settings such as "85mm f/2" change the look only roughly (official).

## Known faults

| Fault | What to do |
|---|---|
| The scene slides: most of ours moved 20 to 32 px (ours) | Another model when layout is locked |
| Edits touch everything: 7.8% of outside pixels clearly changed (ours) | Another model, or `edit_guard.py` |
| Removing figures left their shadows and added a mountain. The prompt had not named the shadows (ours) | Name the shadow, and say what fills the space |
| Warm or yellow cast (reported; sources disagree) | Name the white point: "neutral white walls". Or correct it afterwards |
| Gritty noise in smooth areas (reported for 2.5; unknown for 2.6) | Look at flat areas at full size |
| Harmless prompt blocked | Plain factual wording. The same prompt can pass or fail between runs (reported). Do not resend a blocked prompt unchanged (official) |

## Templates

Written brief with text:

```
USE: [poster for a neighbourhood bake sale]
SCENE: [place, time]
SUBJECT: [who or what, where in the frame]
DETAILS: [materials, colours, medium, light]
TEXT: "[exact words]" at the top centre in [letter style]. No other text.
CONSTRAINTS: [counts, what must not appear, margins]
```

Restyle a picture:

```
Turn image 1 into [medium and visible style]. Preserve the exact layout, proportions and perspective.
Choose materials and light that fit the original. Do not add new elements or text.
```

Check positions afterwards whatever the wording: ours asked for the same thing and the scene still moved.

# nano-banana-3 (Google)

Best at holding a layout, and the largest output. Released 2026-12-08, so outside evidence is thin.

## Sizes

- `aspect`: `1:1 1:4 4:1 1:8 8:1 2:3 3:2 3:4 4:3 4:5 5:4 9:16 16:9 21:9` (official). `resolution`: `1K`, `2K`, `4K`, capital K.
- You cannot ask for pixels. Read the real size from the file.
- **21:9 is really 7:3** (2.333). It returned 3061x1312 at 2K and 6122x2624 at 4K (ours); 1K is 1493x640 (official). A 2048x864 frame is 2.370, so sent as it is, it comes back cropped or reshaped.

Fix for 2048x864: add 7 px above and below, send that, and cut the border off afterwards. The commands are in the recipes under "Exact and very wide shapes".

## Wording

- Write sentences, not keyword lists (official). Long, structured prompts work well, and very short ones give weaker results (reported).
- Edits: "Using image 1, change only the [thing] to [new]. Keep everything else exactly the same: [list]. Change nothing else." (official pattern)
- Number the inputs, give each a role, and say what not to copy (official).
- Hex colours are understood (official).
- It takes edit notes drawn on the picture: "Apply the edits marked in red, then remove the marks." Eight drawn edits all worked in one test; others saw left and right confused, or strokes left in (reported).
- Up to 10 inputs through the adapter. The maker lists up to 4 character references (official).
- Its colours are less saturated than the previous version's (reported). If the user wants strong colour, say so.

## Known faults

| Fault | What to do |
|---|---|
| **Fine diamond grid in smooth dark areas.** Builds up with every edit of an edit, and appears when extending a picture (reported; Google has confirmed it is looking into it) | No prompt fixes it, and a "smooth it" pass made it worse. Go back to the untouched original and paste edits in: recipe "Repair a chain" |
| The whole frame is drawn again, sometimes slightly shifted or darker (reported; darker in ours) | `edit_guard.py` |
| Rough shapes it cannot read stay as they are: black bars meant as closed eyes came back as black bars (ours) | Draw the shape better in the frame, or say in the prompt what the bars turn into |
| Replies with words and no picture | Usually a refusal. The adapter reports it as failed; read the text, then reword plainly |
| Removing something puts a new thing in its place (reported) | Say what fills the gap |
| Tiny text garbles (reported) | Larger text, or add the text yourself afterwards |

## Templates

Rough frame to finished picture:

```
Image 1 is a rough 3D frame. It fixes the exact camera, framing and placement.
Image 2 is a sheet of surface and colour samples. Take only the treatment from it, no objects or layout.
Turn image 1 into [medium and visible style].
What the rough shapes are:
- [colour, shape, place]: [real thing, material]
- ...
Every object keeps the same position, size, outline and overlap as in image 1. Same camera, horizon and crop.
The flat colours in image 1 are labels, not final colours. Add no other objects, text or border.
```

Enlarge a picture you already have:

```
Image 1 is the approved picture. Reproduce it exactly at higher resolution: same objects, positions,
colours, light and style. Sharpen existing edges and surfaces only. Add, remove and move nothing.
```

This enlarging prompt is untested, and the model redraws the picture rather than scaling it. Compare the result with the approved one before using it.

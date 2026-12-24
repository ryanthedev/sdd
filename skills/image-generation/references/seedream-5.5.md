# seedream-5.5 (ByteDance)

Best price, exact sizes, and the least change outside an edit in our test.

## Sizes

- `size: "WxH"`, any pair with 921,600 to 8,294,400 pixels in total and a shape up to 16:1. The output matched the request exactly (ours).
- Useful sizes: 1024x1024, 1536x1024, 1920x1080, 2048x864, 3072x1296, 3840x1620, 4096x1728, 3840x2160.
- Sellers say it stops at about 2K. It returned a 4096x1728 file (ours).
- The price steps up once, above about 2.6 megapixels.

## Wording

- Short, plain sentences: subject, action, place, then style, colour, light, framing (official, older version). Stay under about 600 words; details drop out beyond that (official).
- **One change per request**, then the full list of what stays. Repeat the list every time, because no request remembers the last one (reported).
- Name the target exactly; avoid "it" and "this" (official, older version).
- Refer to inputs as "Image 1", "Image 2" in upload order, and give each a job. Inputs without one blend together (reported).
- Put wanted text in quotes and add "No other text" (reported).

## Known faults

| Fault | What to do |
|---|---|
| **A whole picture given as style reference pulls its layout along.** At 4096x1728 our frame came back with bigger people and details from the style picture; at 2048x864, with the same inputs, it did not (one run each, so size may not be the cause) | Send a sheet of cut-out samples instead of the whole picture: recipe "Give a model a style". That fix is reported for Seedream 5.0 Pro and untested on 5.5 |
| Chains of edits darken slowly, about half a level out of 255 per round (reported) | Start from the original each time and paste back |
| A recolour spills onto nearby lettering (reported) | Paste back with a tight mask |
| Flat cartoon styles drift towards glossy and semi-realistic (reported, one prompt) | "Flat colour only, hard edges, no gradients or gloss" |
| Extra objects or headings appear (reported; two new splashes in ours) | Counts, "add no other objects", or paste back |
| A real face loses its likeness (reported) | Add a close-up of the face as a second input, and check |

The maker claims pixel-level preservation over 100 edits. Nobody independent has shown it, and ours changed 0.9% of the outside pixels in one edit.

## Templates

Remove something:

```
Remove [the thing] and its shadow from this picture. Fill the space with what is behind it:
[the wall, the floor boards and their grain]. Change nothing else. Every other shape, line, colour,
light and texture stays exactly where and as it is, with the same framing and crop.
```

Change something:

```
Change the [thing, by colour and place] to [new look]. Keep its position, size and outline.
Everything else stays unchanged: [list]. Same framing, light and colours.
```

Rough frame: use the template on the nano-banana-3 page, at the frame's own size.

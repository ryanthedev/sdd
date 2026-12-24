# Recipes

The code blocks use plain file names. Write your own paths inside the Python; shell variables do not work there.

## Contents

1. Rough 3D frame to finished picture
2. Give a model a style
3. Change one thing and keep every other pixel
4. Repair a chain of edits
5. Same character across pictures
6. Exact and very wide shapes
7. Exploring looks

## 1. Rough 3D frame to finished picture

1. Render the frame in the shape you need. Give neighbouring objects clearly different colours; pale on pale gets lost (reported). Turn on soft contact shadows, so the model can read depth.
2. Fix shapes that do not read as the thing. A black bar stays a black bar (ours).
3. For `nano-banana-3`, pad the frame to its shape first (section 6).
4. Send the frame as image 1. If a picture sets the style, send a sample sheet as image 2 (section 2).
5. Use the rough-frame template on the nano-banana-3 page. List every shape by colour and place. If the frame has a clear light direction, name the same one in the prompt.
6. Try it at 2K. When the prompt works, run it at 4K with the same inputs, and check again: it is a new picture, not a larger copy.
7. Remove the padding, scale to the final size, and overlay it on the frame:

```bash
uv run --with pillow python - <<'PY'
from PIL import Image
frame = Image.open("frame.png").convert("RGB")
out = Image.open("final.png").convert("RGB").resize(frame.size, Image.LANCZOS)
Image.blend(frame, out, 0.5).save("overlay.png")
PY
```

Doubled edges show what moved. Go object by object. A shift of the whole picture can be corrected in code; one object that moved or grew means another try.

## 2. Give a model a style

Words first: medium, edges or line, shading, colours, light, texture. Repeat them unchanged in every prompt of a set.

A whole finished picture as reference can drag its objects and layout into the result (ours, once). Cut four to six patches that show only surface, edge and colour, with no complete object in any, and tile them:

```bash
uv run --with pillow python - <<'PY'
from PIL import Image
src = Image.open("style.png").convert("RGB")
boxes = [(40,60),(400,80),(900,500),(1000,120)]   # top-left corners you picked by looking
s = 320
sheet = Image.new("RGB", (2*s, 2*s))
for i, (x, y) in enumerate(boxes):
    sheet.paste(src.crop((x, y, x+s, y+s)), ((i%2)*s, (i//2)*s))
sheet.save("samples.png")
PY
```

In the prompt: "Image 2 is a sheet of samples, not a scene. Take only its surface, edges and colours."

## 3. Change one thing and keep every other pixel

OpenAI's own advice for pixel-identical areas is to paste the approved edit into the original. A mask inside the model would not change that: masks steer, they do not lock.

1. **Start from the untouched master**, whole and at its own shape. For `nano-banana-3`, pad it first, and pad the mask the same way.
2. **Ask for one change.** Name the thing and its shadow, reflection and glow. Say what fills the space.
3. **Make the mask**, the size of the master, white where change is allowed. Cover the thing and everything it casts, to the very end, plus about 20 px:

```bash
uv run --with pillow python - <<'PY'
from PIL import Image, ImageDraw
m = Image.new("L", Image.open("master.png").size, 0)
d = ImageDraw.Draw(m)
d.polygon([(1180,300),(1420,300),(1440,700),(1800,790),(1780,840),(1160,760)], fill=255)  # thing + shadow
m.save("mask.png")
PY
```

4. **Run `edit_guard.py`** (command in SKILL.md): `master.png model.png mask.png out.png`. It resizes the output to the master, lines it up, matches the colours outside the mask and pastes the white area with a soft inner edge.
5. **Read its numbers.** `max_diff_outside_mask` must be 0. In our three edits the shift was under 1 px and the scale within 0.2% (ours). A scale more than 1% off, or a shift of many pixels, means the model redrew the scene: try again. If the script stops because it cannot line the pictures up, do the same. `seam_band_dE` includes the wanted change, so do not judge by it alone.
6. **Look along the mask edge.** The numbers cannot see a mask that is too small. In one of our tests every number passed, but the mask stopped halfway along a shadow and left a cut-off piece on the ground. The script also writes `out.png.diff.png`, bright where the model changed something: anything the edit needed that lies outside the mask shows up there. Enlarge the mask and run the script again. That costs nothing.

The script handles 8-bit pictures without transparency, and it needs a good part of the frame outside the mask to line up on.

**Small target in a large picture:** cut out a generous region around it at a size the model accepts, edit that, run the script on the cut-out, and paste the result back at the same place (untested).

**Second change:** use the last `out.png` as BEFORE and as the input. Everything not yet edited is still the original. Changes in separate places can also be asked for at the same time, each from the master, and then pasted one after another, with the running `out.png` as BEFORE.

## 4. Repair a chain of edits

Feeding each result into the next edit redraws the whole picture every time. Darkening, grit, and on `nano-banana-3` a fine grid build up. A smoothing or brightening pass is one more redraw, and made the grid worse (reported).

1. Stop sending the damaged files to a model. Keep them on disk.
2. List the changes that are still wanted, each with the area it touches.
3. Do changes that affect the whole frame, such as light or weather, first and in one request from the master. That result becomes the new master.
4. Do each local change on the running `out.png`, cheapest way first:
   - **If you kept the file from the step where the change first appeared**, paste that area across: run `edit_guard.py` with that step file as the model output. It costs nothing and keeps the version the user already accepted. Early steps carry little damage (untested).
   - **If that area looks damaged, or the file is gone**, ask for the change again by section 3. Ask for overlapping changes in one request.
5. Compare the end result with the master, not with the last damaged step. Outside all the masks the difference must be 0.

If the original is gone, start from the earliest step you have.

## 5. Same character across pictures

1. Make one master of your own character: whole figure, neutral pose, even light, plain background, everything that identifies them in view.
2. Make side, back and face views from the master, and check them against it. A reference only carries what it shows (reported).
3. Make every new picture from the master views, never from the last picture.
4. Say which picture is the character. Name what to keep by category: "same face, hair, coat and proportions". List clothing that must not go missing; a jacket has been dropped (reported). Give the new pose, or the old one carries over.
5. Repeat the style in words each time. The character can hold while the style drifts (reported).
6. Use one model for the whole set.

Prompt: "Image 1 is the character sheet. Show the same character [action] in [place]. Keep the face, hair, coat, colours and proportions. Do not redesign the character. Style: [the same words every time]."

## 6. Exact and very wide shapes

**`seedream-5.5` and `gpt-image-2.6`:** ask for the size. If the file comes back at another size, something went wrong; do not stretch it.

**`nano-banana-3`:** pick the nearest aspect, pad the input to it, and cut the padding off. For a 2048x864 input at 21:9 (really 7:3):

```bash
uv run --with pillow python - <<'PY'
from PIL import Image
src = Image.open("frame.png").convert("RGB")            # 2048x864
pad = Image.new("RGB", (2048, 878))
pad.paste(src.crop((0, 0, 2048, 1)).resize((2048, 7)), (0, 0))
pad.paste(src, (0, 7))
pad.paste(src.crop((0, 863, 2048, 864)).resize((2048, 7)), (0, 871))
pad.save("frame-padded.png")
PY
# send frame-padded.png with aspect "21:9", then:
uv run --with pillow python - <<'PY'
from PIL import Image
out = Image.open("model.png").convert("RGB")
cut = round(out.height * 7 / 878)                       # 10 px at 2K, 21 px at 4K
out = out.crop((0, cut, out.width, out.height - cut))
out.resize((3840, 1620), Image.LANCZOS).save("final.png")   # or (2048, 864)
PY
```

For an edit, run `edit_guard.py` with the padded master and a mask padded with black, then cut 7 px off its result. We ran this on a real edit: the shift was under 0.1 px.

For other shapes, work out the padding from the aspect: height = width / ratio, or width = height x ratio. Pad the short direction and never squeeze.

**Very wide pictures without an input** (fixes untested):
- Repeated objects: give counts, and say what is in the left, the middle and the right.
- Smeared ends: say what runs off each edge.

## 7. Exploring looks

1. Write one neutral description of the scene: what is there and where. Reuse it word for word.
2. Write each look as its own style block of visible properties. Make the blocks differ in medium and edges, not only in colour.
3. Decide what is being compared. For different models, use the same prompt on all three. For different looks, use one style block each; the model can be the same or not.
4. Use the cheap settings in SKILL.md, price with `dryRun`, and send together.
5. Show them labelled. Throw out only broken ones. The user picks.
6. Send the pick back in as image 1 and ask for it larger, everything kept. Use the enlarging prompt on the nano-banana-3 page. Running the original prompt again at a higher setting gives a different picture.

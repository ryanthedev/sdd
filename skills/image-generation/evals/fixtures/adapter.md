# The picture tool you would call: adapter `image-api`

`dispatch(adapter:"image-api", kind:"image", model, prompt, images?, params?, outputPath, dryRun?)`

| model | params it accepts |
|---|---|
| `nano-banana-3` | `aspect` (default "21:9"), `resolution` "1K", "2K" or "4K" (default "2K") |
| `seedream-5.5` | `size` "WxH" (default "2048x864") |
| `gpt-image-2.6` | `size` "WxH" (default "2048x864"), `quality` "low", "medium" or "high" (default "high") |

- A param that does not belong to the model is refused.
- `images`: up to 10 input files, in order. `outputPath`: required, ends in .png.
- One job makes one picture. Jobs are paid by API key. There is no automatic retry.
- `dryRun: true` returns a cost estimate and sends nothing.
- There is no mask, seed or negative-prompt parameter.
- Jobs run at the same time; `wait` collects them.
- Python and `uv` are available on the machine.

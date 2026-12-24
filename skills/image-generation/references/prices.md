# Prices and measurements (2026-12-24)

Everything dated is on this page. If it is more than a few months old, trust `dryRun` instead.

## What a picture costs

| Model | Setting | Picture | Each input picture |
|---|---|---|---|
| `seedream-5.5` | up to 2,601,123 pixels (2048x864, 1920x1080, 1536x1536) | $0.020 | about $0.008 |
| | larger, up to the limit | $0.035 | about $0.008 |
| `gpt-image-2.6` at 2048x864 | low | $0.013 | about $0.010 |
| | medium | $0.023 | about $0.010 |
| | high | $0.027 | about $0.010 |
| `gpt-image-2.6` at 3840x1648 | low / medium / high | $0.030 / $0.050 / $0.063 | not measured |
| `nano-banana-3` | 1K / 2K / 4K | $0.034 / $0.050 / $0.113, plus $0.01 to $0.03 for its thinking | under $0.002 |

Picture prices are official and match our bills. The maker charges more for Seedream above 4.6 megapixels, but the gateway billed us the $0.035 rate at 4096x1728 (one run). Input prices are worked out from our bills.

- On GPT, `high` costs only about 20% more than `medium`. With two inputs at 2048x864, dropping from high to low saves about 28% of the job. Each input you leave out saves about 20%.
- The adapter's own estimate errs high on purpose.

## What our test measured

One run per model through the gateway: a rough 3D frame plus a style picture, turned into one wide cartoon scene. Then two figures were removed from the finished picture. Calls took 22 to 37 seconds.

| Job | Model | Output | Paid | Result |
|---|---|---|---|---|
| Frame to picture | `nano-banana-3` 2K | 3061x1312 | $0.076 | objects moved 0 to 8 px |
| | `nano-banana-3` 4K | 6122x2624 | $0.143 | 0 to 4 px |
| | `seedream-5.5` | 2048x864 | $0.036 | 1 to 9 px |
| | `seedream-5.5` | 4096x1728 | $0.051 | took layout from the style picture |
| | `gpt-image-2.6` high | 2048x864 | $0.049 | most of the scene 20 to 32 px left |
| Remove two figures | `seedream-5.5` | 2048x864 | $0.028 | 0.9% of outside pixels clearly changed |
| | `nano-banana-3` 2K | 3061x1312 | $0.061 | 1.4%, slightly darker |
| | `gpt-image-2.6` high | 2048x864 | $0.040 | 7.8%, shadows left in, a mountain added |

Both large files hold fine detail that a plain enlargement of the smaller one does not. Whether that is drawn or invented by the maker's own upscaling is not known.

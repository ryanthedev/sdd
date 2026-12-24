#!/usr/bin/env python3
"""edit_guard.py BEFORE MODEL_OUTPUT MASK OUT.png   (MASK: white = allowed to change, BEFORE-sized)
Align model output to BEFORE, colour match, paste only inside MASK, report unwanted change.
Needs: opencv-python-headless numpy scikit-image. 8-bit images; alpha is not handled."""
import sys, json, cv2, numpy as np
from skimage.metrics import structural_similarity

def load(p, flag=cv2.IMREAD_COLOR):
    im = cv2.imread(p, flag)
    if im is None: sys.exit(f"cannot read {p}")
    return im

def main(a_p, b_p, m_p, out_p):
    a, b, m = load(a_p), load(b_p), load(m_p, cv2.IMREAD_GRAYSCALE)
    h, w = a.shape[:2]
    if m.shape != (h, w): sys.exit("mask must be the same size as BEFORE")
    native = b.shape[1], b.shape[0]
    b = cv2.resize(b, (w, h), interpolation=cv2.INTER_LANCZOS4)  # any aspect error shows up in sx/sy
    outside = (cv2.dilate(m, np.ones((31, 31), np.uint8)) < 128).astype(np.uint8)
    if outside.mean() < 0.1: sys.exit("mask leaves <10% of the frame to align on")
    ga, gb = (cv2.cvtColor(x, cv2.COLOR_BGR2GRAY).astype(np.float32) for x in (a, b))
    W = np.eye(2, 3, dtype=np.float32)
    crit = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 200, 1e-7)
    # W maps BEFORE coords -> output coords. Raises if it cannot converge: do not paste blind.
    _, W = cv2.findTransformECC(ga, gb, W, cv2.MOTION_AFFINE, crit, outside, 5)
    al = cv2.warpAffine(b, W, (w, h), flags=cv2.INTER_LANCZOS4 | cv2.WARP_INVERSE_MAP,
                        borderMode=cv2.BORDER_REPLICATE)
    valid = cv2.warpAffine(np.ones((h, w), np.uint8), W, (w, h),
                           flags=cv2.INTER_NEAREST | cv2.WARP_INVERSE_MAP)
    ref = (outside & valid).astype(bool)
    # per-channel gain+offset fitted on unchanged pixels, dropping the worst 10%
    fixed = al.astype(np.float32)
    for c in range(3):
        x, y = fixed[..., c][ref].astype(np.float64), a[..., c][ref].astype(np.float64)
        keep = np.abs(x - y) <= np.percentile(np.abs(x - y), 90)
        g, o = np.polyfit(x[keep], y[keep], 1) if x[keep].std() > 1 else (1.0, 0.0)
        fixed[..., c] = fixed[..., c] * g + o
    fixed = np.clip(fixed + 0.5, 0, 255).astype(np.uint8)

    lab = lambda x: cv2.cvtColor(x.astype(np.float32) / 255, cv2.COLOR_BGR2LAB)
    def stats(x):
        d = np.linalg.norm(lab(x) - lab(a), axis=2)  # CIE76 delta E
        _, s = structural_similarity(a, x, channel_axis=2, full=True, data_range=255)
        return dict(dE_mean=float(d[ref].mean()), pct_dE_over_5=float((d[ref] > 5).mean() * 100),
                    ssim=float(s.mean(axis=2)[ref].mean()))
    # feather INSIDE the mask only, so every black-mask pixel stays the original byte for byte
    hard = (m >= 128).astype(np.uint8)
    alpha = np.clip(cv2.distanceTransform(hard, cv2.DIST_L2, 5) / 8.0, 0, 1)
    alpha = (alpha * valid)[..., None]
    out = np.clip(fixed * alpha + a * (1 - alpha) + 0.5, 0, 255).astype(np.uint8)
    cv2.imwrite(out_p, out)
    heat = np.clip(np.linalg.norm(lab(fixed) - lab(a), axis=2) * 12, 0, 255).astype(np.uint8)
    cv2.imwrite(out_p + ".diff.png", heat)
    seam = (hard - cv2.erode(hard, np.ones((17, 17), np.uint8))).astype(bool)
    print(json.dumps(dict(
        output_native_size=native,
        shift_px=[float(W[0, 2]), float(W[1, 2])],
        scale=[float(np.hypot(W[0, 0], W[1, 0])), float(np.hypot(W[0, 1], W[1, 1]))],
        centre_shift_px=float(np.linalg.norm(W @ [w / 2, h / 2, 1] - [w / 2, h / 2])),
        raw_resized=stats(b), aligned_colour_matched=stats(fixed),
        seam_band_dE=float(np.linalg.norm(lab(fixed) - lab(a), axis=2)[seam].mean()) if seam.any() else None,
        max_diff_outside_mask=int(cv2.absdiff(out, a)[hard == 0].max())), indent=1))

if __name__ == "__main__":
    if len(sys.argv) != 5: sys.exit(__doc__)
    main(*sys.argv[1:])

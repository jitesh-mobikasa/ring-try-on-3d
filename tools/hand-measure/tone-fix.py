"""Colour-correct the Gemini ring-hand tone photos (developer tool, run once after replacing the photos).
- deep : the AI output is nearly black and flat with bright pink 'stuck-on' nails → lift the shadows, warm it up,
         and tint the nails towards a natural darker nail bed.
- light: came out the same as fair → recolour fair to sit halfway between fair and medium.
Writes source/ring-hand-gemini-<tone>-fixed.png (originals untouched)."""
import numpy as np
from PIL import Image, ImageFilter

def load(n): return np.asarray(Image.open(f'source/ring-hand-gemini-{n}.png').convert('RGB')).astype(float)
def save(a, n): Image.fromarray(np.clip(a, 0, 255).astype(np.uint8)).save(f'source/ring-hand-gemini-{n}-fixed.png')
def soft(mask, r=2): return np.asarray(Image.fromarray((mask * 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(r))).astype(float)[..., None] / 255

# ---- deep
a = load('deep'); hand = (a.min(2) < 215).astype(float)
lum = a.mean(2)
nail = ((a[..., 0] > 140) & (a[..., 0] - a[..., 2] < 60) & (lum > 120) & (lum < 230)).astype(float)   # pale pink nails on dark skin
skin = hand * (1 - nail)
# levels: darker than the AI photo (gamma), a little warm
g = 255 * (a / 255) ** 1.3
g *= np.array([0.95, 0.88, 0.84])
out = a * (1 - soft(skin, 1.5)) + g * soft(skin, 1.5)
# nails: natural nail bed on deep skin = muted mauve-beige, keep the shading of the original nail
shade = (lum / max(1, np.percentile(lum[nail > 0], 60)))[..., None] if nail.any() else 1
bed = np.array([168, 128, 118]) * np.clip(shade, .7, 1.15)
nm = soft(nail, 2.5) * .45
out = out * (1 - nm) + bed * nm
save(out, 'deep')

# ---- light: fair recoloured halfway to medium (per-channel ratio on skin only)
f, m = load('fair'), load('medium')
hf = f.min(2) < 200
tf, tm = f[hf].mean(0), m[m.min(2) < 200].mean(0)
target = (tf + tm) / 2
lf = f.mean(2); nail_f = ((lf > 175) & (f[..., 0] - f[..., 2] < 45) & hf).astype(float)
k = soft(hf.astype(float) * (1 - nail_f), 1.5)
save(f * (1 - k) + f * (target / tf) * k, 'light')
print('deep, light fixed; light target', target.round())

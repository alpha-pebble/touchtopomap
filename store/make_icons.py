"""Every picture the store and the launcher need, from one drawing.
Contour lines spreading from a fingertip like ripples; the finger is the GPS dot.
Run: python store/make_icons.py"""
import math, os
import numpy as np
from PIL import Image, ImageDraw, ImageFont
HERE = os.path.dirname(os.path.abspath(__file__))
FOREST, LINE, WHITE, DOT = (0, 85, 0), (255, 255, 170), (255, 255, 255), (0, 85, 255)

def ring(cx, cy, r, wob, n=360):
    """A closed contour: a circle bent by a few harmonics, more so further out."""
    out = []
    for i in range(n):
        a = 2 * math.pi * i / n
        k = 1 + wob * (0.55 * math.sin(2 * a + 0.6) + 0.30 * math.sin(3 * a + 2.1) + 0.15 * math.sin(5 * a))
        out.append((cx + r * k * math.cos(a), cy + r * k * math.sin(a)))
    return out

def stroke(d, pts, w, color):
    """A round pen dragged along the path: PIL's own thick lines crack at the joints."""
    for (x0, y0), (x1, y1) in zip(pts, pts[1:] + pts[:1]):
        n = max(1, int(math.hypot(x1 - x0, y1 - y0) / (w / 8)))
        for k in range(n):
            x, y = x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n
            d.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=color)

def tile(size, rings, line_w, dot_r, halo, ss=8):
    S = size * ss
    im = Image.new('RGB', (S, S), FOREST)
    d = ImageDraw.Draw(im)
    c = S / 2
    for r, wob in rings:
        stroke(d, ring(c, c, r * S, wob), line_w * S, LINE)
    for rad, col in ((dot_r + halo, WHITE), (dot_r, DOT)):
        d.ellipse([c - rad * S, c - rad * S, c + rad * S, c + rad * S], fill=col)
    return im.resize((size, size), Image.LANCZOS)

BIG = [(0.25, 0.10), (0.36, 0.13), (0.47, 0.15), (0.59, 0.17)]
MID = [(0.27, 0.10), (0.40, 0.13), (0.54, 0.16)]

def menu(size=25, ss=16):
    """Launcher icon: Pebble's 64 colours only, hard edges, and its own background so it
    reads the same on a white list and on a coloured selection bar."""
    S = size * ss
    c = S / 2
    def mask(draw):
        m = Image.new('L', (S, S), 0)
        draw(ImageDraw.Draw(m))
        return np.asarray(m.resize((size, size), Image.BOX)) > 127
    disc = lambda r: (lambda d: d.ellipse([c - r * ss, c - r * ss, c + r * ss, c + r * ss], fill=255))
    a = np.zeros((size, size, 4), np.uint8)
    a[mask(lambda d: d.rounded_rectangle([0, 0, S, S], 5 * ss, fill=255))] = FOREST + (255,)
    inside = a[..., 3] > 0
    for r, wob in ((7.6, .07), (11.6, .10)):
        a[mask(lambda d: stroke(d, ring(c, c, r * ss, wob), 1.55 * ss, 255)) & inside] = LINE + (255,)
    a[mask(disc(4.6))] = WHITE + (255,)
    a[mask(disc(3.1))] = DOT + (255,)
    return Image.fromarray(a, 'RGBA')

def banner(w=720, h=320, ss=2):
    W, H = w * ss, h * ss
    y, x = np.mgrid[0:H, 0:W].astype(np.float64)
    x /= H; y /= H
    def hill(cx, cy, sx, sy, a): return a * np.exp(-(((x - cx) / sx) ** 2 + ((y - cy) / sy) ** 2))
    z = (hill(1.80, .50, .38, .40, 1.0) + hill(.35, 1.0, .6, .45, .55) + hill(1.0, -.05, .45, .3, .45)
         + hill(2.3, 1.05, .4, .4, .5)) * 11
    gy, gx = np.gradient(z)
    dist = np.abs(z - np.round(z)) / np.maximum(np.hypot(gx, gy), 1e-6)     # px to the nearest contour
    major = np.round(z) % 5 == 0
    half = np.where(major, 1.5, .8) * ss
    cover = np.clip(half - dist + .5, 0, 1)[..., None]
    base = np.array(FOREST) * (1 - .0) + np.clip(z / 11, 0, 1)[..., None] * np.array([18, 45, 18])
    fade = np.clip((x - 1.30) / .22, .20, 1)[..., None]                       # quiet behind the text
    img = base * (1 - cover * fade) + np.array(LINE) * cover * fade
    im = Image.fromarray(np.clip(img, 0, 255).astype(np.uint8), 'RGB')
    d = ImageDraw.Draw(im); cx, cy = 1.80 * H, .50 * H
    for rad, col in ((22, WHITE), (16, DOT)):
        d.ellipse([cx - rad * ss, cy - rad * ss, cx + rad * ss, cy + rad * ss], fill=col)
    f = lambda n, s: ImageFont.truetype(os.path.join(os.environ['WINDIR'], 'Fonts', n), s * ss)
    d.text((38 * ss, 92 * ss), 'TouchTopoMap', font=f('segoeuib.ttf', 52), fill=WHITE)
    d.text((40 * ss, 164 * ss), 'A topographic map\nyou move with your finger', font=f('segoeui.ttf', 25), fill=LINE, spacing=6 * ss)
    return im.resize((w, h), Image.LANCZOS)

if __name__ == '__main__':
    put = lambda im, *p: im.save(os.path.join(HERE, *p), optimize=True)
    put(tile(80, MID, .050, .115, .045), 'icon_small_80.png')
    put(tile(144, BIG, .036, .100, .036), 'icon_large_144.png')
    put(tile(512, BIG, .036, .100, .036, 4), 'icon_master_512.png')
    put(banner(), 'banner_720x320.png')
    m = menu(); m.quantize(8).save(os.path.join(HERE, '..', 'resources', 'images', 'menu_icon.png'), optimize=True)
    m.quantize(8).save(os.path.join(HERE, 'menu_icon_25.png'), optimize=True)

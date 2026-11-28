"""Generates extension/icons/*.png (red play tile with a slash). Requires Pillow."""
from pathlib import Path
from PIL import Image, ImageDraw

S = 512
img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
d.rounded_rectangle([24, 88, S - 24, S - 88], radius=96, fill=(204, 0, 0, 255))
d.polygon([(206, 172), (206, 340), (346, 256)], fill=(255, 255, 255, 255))
# slash: dark outline then white bar
d.line([(84, 444), (428, 68)], fill=(33, 33, 33, 255), width=64)
d.line([(84, 444), (428, 68)], fill=(255, 255, 255, 255), width=32)

out = Path(__file__).resolve().parent.parent / "extension" / "icons"
out.mkdir(parents=True, exist_ok=True)
for n in (16, 32, 48, 128):
    img.resize((n, n), Image.LANCZOS).save(out / f"{n}.png", optimize=True)

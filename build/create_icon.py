from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

root = Path(__file__).resolve().parent
size = 256
image = Image.new("RGBA", (size, size), (8, 11, 16, 255))
draw = ImageDraw.Draw(image)
for y in range(size):
    ratio = y / (size - 1)
    color = (int(16 + 12 * ratio), int(20 + 9 * ratio), int(27 + 5 * ratio), 255)
    draw.line((0, y, size, y), fill=color)
draw.rounded_rectangle((7, 7, 249, 249), radius=54, outline=(229, 185, 111, 255), width=5)
draw.ellipse((147, 24, 224, 101), fill=(229, 185, 111, 32))
draw.rectangle((36, 48, 91, 53), fill=(229, 185, 111, 255))
font_path = Path("C:/Windows/Fonts/segoeuib.ttf")
font = ImageFont.truetype(str(font_path), 108) if font_path.exists() else ImageFont.load_default(size=108)
text = "CE"
bbox = draw.textbbox((0, 0), text, font=font)
x = (size - (bbox[2] - bbox[0])) / 2
y = (size - (bbox[3] - bbox[1])) / 2 - bbox[1] + 8
draw.text((x, y), text, font=font, fill=(241, 204, 143, 255))
draw.text((128, 211), "STUDIO", font=ImageFont.truetype(str(font_path), 17) if font_path.exists() else ImageFont.load_default(size=17), fill=(170, 178, 188, 255), anchor="mm")
image.save(root / "icon.png")
image.save(root / "icon.ico", sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)])
print(root / "icon.png")

"""Draw the profile pictures members choose from, and the sheet that shows them all.

Run from the repository root with Pillow installed:  python3 scripts/make-avatars.py
The pictures are committed, so this only needs running again if the lists below change.
The names and their order must match PICTURES and AVATARS in src/nicknames.ts.
"""
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
BOLD = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
OUT = Path('assets/avatars')

# A picture is a symbol from the font, or the name of a shape drawn below where the font's own is too thin to read small.
PICTURES = [
    ('Sun', '\u2600'), ('Moon', 'moon'), ('Star', '\u2605'), ('Heart', '\u2665'), ('Cloud', '\u2601'),
    ('Umbrella', '\u2602'), ('Snowflake', '\u2744'), ('Flower', '\u273f'), ('Clover', '\u2618'), ('Music', '\u266b'),
    ('Anchor', '\u2693'), ('Bolt', 'bolt'), ('Horse', '\u265e'), ('Flag', '\u2691'), ('Plane', '\u2708'),
    ('Gear', '\u2699'), ('Crown', '\u265b'), ('Castle', '\u265c'), ('Diamond', '\u2666'), ('Sparkle', '\u2726'),
]
COLOURS = [
    ('Blue', '#4C6EF5'), ('Grey', '#6C757D'), ('Green', '#2F9E44'), ('Orange', '#E8590C'), ('Red', '#E03131'), ('Pink', '#D6336C'),
]
SCALE = 4  # drawn large and shrunk, so the edges are smooth


def glyph(draw, centre, size, symbol, fill, behind):
    """Draw one symbol so that its ink, not its text box, is centred on `centre` and fits in `size`."""
    x, y = centre
    if symbol == 'moon':
        # A full disc with a bite taken out of it, in the colour behind.
        radius = size * 0.36
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=fill)
        draw.ellipse((x - radius * 0.35, y - radius * 1.2, x + radius * 1.55, y + radius * 0.7), fill=behind)
        return
    if symbol == 'bolt':
        unit = size * 0.4
        points = [(0.15, -1.0), (-0.6, 0.12), (-0.05, 0.12), (-0.25, 1.0), (0.6, -0.22), (0.05, -0.22), (0.45, -1.0)]
        draw.polygon([(x + px * unit, y + py * unit) for px, py in points], fill=fill)
        return
    font = ImageFont.truetype(FONT, size)
    left, top, right, bottom = font.getbbox(symbol)
    # Shrink any symbol that is wider or taller than the space it is given.
    biggest = max(right - left, bottom - top)
    if biggest > size * 0.9:
        font = ImageFont.truetype(FONT, int(size * size * 0.9 / biggest))
        left, top, right, bottom = font.getbbox(symbol)
    draw.text((centre[0] - (left + right) / 2, centre[1] - (top + bottom) / 2), symbol, font=font, fill=fill)


def picture(symbol, colour, side=256):
    big = Image.new('RGB', (side * SCALE, side * SCALE), colour)
    # Discord shows avatars in a circle, so the symbol stays well inside one.
    glyph(ImageDraw.Draw(big), (side * SCALE / 2, side * SCALE / 2), int(side * SCALE * 0.56), symbol, 'white', colour)
    return big.resize((side, side), Image.LANCZOS)


def sheet():
    """Every picture with its name, for the step where one is tapped."""
    cell, columns, pad, label = 150, 5, 24, 40
    rows = -(-len(PICTURES) // columns)
    width = pad * 2 + columns * cell
    height = pad * 2 + rows * (cell + label)
    big = Image.new('RGB', (width * SCALE, height * SCALE), '#1E1F22')
    draw = ImageDraw.Draw(big)
    text = ImageFont.truetype(BOLD, 20 * SCALE)
    for index, (name, symbol) in enumerate(PICTURES):
        x = (pad + (index % columns) * cell + cell / 2) * SCALE
        y = (pad + (index // columns) * (cell + label) + cell / 2) * SCALE
        radius = (cell / 2 - 12) * SCALE
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill='#3A3C43')
        glyph(draw, (x, y), int(radius * 1.15), symbol, 'white', '#3A3C43')
        draw.text((x, y + radius + 18 * SCALE), name, font=text, fill='#DBDEE1', anchor='mm')
    return big.resize((width, height), Image.LANCZOS)


def strip(symbol):
    """One picture in each colour, for the step where the colour is tapped."""
    cell, pad, label = 130, 20, 40
    width = pad * 2 + len(COLOURS) * cell
    height = pad * 2 + cell + label
    big = Image.new('RGB', (width * SCALE, height * SCALE), '#1E1F22')
    draw = ImageDraw.Draw(big)
    text = ImageFont.truetype(BOLD, 20 * SCALE)
    for index, (name, colour) in enumerate(COLOURS):
        x = (pad + index * cell + cell / 2) * SCALE
        y = (pad + cell / 2) * SCALE
        radius = (cell / 2 - 10) * SCALE
        draw.ellipse((x - radius, y - radius, x + radius, y + radius), fill=colour)
        glyph(draw, (x, y), int(radius * 1.15), symbol, 'white', colour)
        draw.text((x, y + radius + 18 * SCALE), name, font=text, fill='#DBDEE1', anchor='mm')
    return big.resize((width, height), Image.LANCZOS)


OUT.mkdir(parents=True, exist_ok=True)
for name, symbol in PICTURES:
    for colour_name, colour in COLOURS:
        picture(symbol, colour).save(OUT / f'{name.lower()}-{colour_name.lower()}.png', optimize=True)
    strip(symbol).save(OUT / f'strip-{name.lower()}.png', optimize=True)
sheet().save(OUT / 'sheet.png', optimize=True)
print(len(list(OUT.glob('*.png'))), 'files')

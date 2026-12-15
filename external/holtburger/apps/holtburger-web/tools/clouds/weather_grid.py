#!/usr/bin/env python3
"""Build or check the 64 x 64 straight-channel weather grids used by CloudVolume.

Run python3 tools/clouds/weather_grid.py [--check] with Pillow installed.
Every PNG channel is an independent cloud layer. Resizing an RGBA image
directly would premultiply by the storm layer and discard the other decks.
"""
import argparse
from pathlib import Path

from PIL import Image

ASSETS = Path(__file__).resolve().parents[2] / "assets" / "clouds"
SIZE = 64


def weather_grid(source):
    with Image.open(source) as image:
        if image.mode != "RGBA" or image.size != (512, 512):
            raise ValueError(f"{source} should be a 512 x 512 RGBA weather map")
        # Match mip 3 with a box filter, including RGB at zero alpha.
        bands = [p.resize((SIZE, SIZE), Image.Resampling.BOX) for p in image.split()]
        return Image.merge("RGBA", bands).tobytes()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail on missing or stale grids")
    args = parser.parse_args()
    for name in ("local_weather", "local_weather_dereth", "local_weather_nasa"):
        grid = weather_grid(ASSETS / f"{name}.png")
        output = ASSETS / f"{name}.grid.bin"
        if args.check:
            if not output.exists() or output.read_bytes() != grid:
                raise SystemExit(f"Regenerate {output} with tools/clouds/weather_grid.py")
        else:
            output.write_bytes(grid)
        print(output.name, len(grid))


if __name__ == "__main__":
    main()

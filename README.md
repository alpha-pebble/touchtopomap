# TouchTopoMap

A topographic map for the Pebble Time 2 that you move with your finger.

**[Get it in the Pebble appstore](https://apps.repebble.com/6fb30f4c8fe64aaba541d4a3)**

![TouchTopoMap](store/banner_720x320.png)

<img src="store/frame_example.png" width="300" alt="A map frame exactly as the watch receives it: 200x228 pixels, 16 colours">

*A frame exactly as the watch receives it: 200×228 pixels, 16 colours (Grand Canyon).
Map data © OpenStreetMap contributors, SRTM; map style © OpenTopoMap (CC-BY-SA).*

## Controls

| | |
|---|---|
| Drag | move the map |
| UP / DOWN | zoom out / in |
| SELECT | centre on my position |
| Hold SELECT | follow me; dragging turns it off |
| Hold UP | help and credits |

The arrow points to true north and turns green when the map is lined up with the ground.
The number at the bottom right is the bearing of 12 o'clock; `~` means the compass is still
calibrating, `!` that it cannot be trusted yet. **If it is plainly wrong, take off the metal
strap**: ours stopped the magnetometer until it was removed and put back.

## How it works

There is no server. The phone does the work in PebbleKit JS, which has no canvas and no
image decoder, so this repo carries its own:

```
fetch PNG tiles -> inflate + unfilter -> crop the view across tiles
    -> 16 colours -> pack 4 bits per pixel -> 8000-byte AppMessages -> watch
```

The watch never sees a latitude. It holds rectangles of palette indices, moves them under
your finger, and draws the dot, the scale and the arrow on top. Beneath the sharp frame lies
a half-resolution one that reaches 64 px further on every side, so a drag uncovers map.

Measured on a Pebble Time 2 with an iPhone, in case you are building something similar:

| | |
|---|---|
| AppMessage throughput, 256-byte chunks | 6 KB/s |
| ... 1024 | 16 KB/s |
| ... 2048 | 24 KB/s |
| ... 8000 (inbox opened at 8192) | 40-42 KB/s |
| Unpacking a full 4 bpp screen into the framebuffer | 1.8 ms |
| Sustained full-screen redraw | 25 fps |
| Touch position updates while dragging | up to 73/s |
| Decoding a 256x256 PNG tile in PebbleKit JS | 51 ms |

Worth knowing before you start:

- Call `window_set_touch_bridge_disabled(window, true)` or the system eats your touches.
- `pan_recognizer` is locked to one axis; free dragging needs the raw `TouchService`.
- Measure every pan from the frame **on screen** and send its id along. Applied to the
  phone's own idea of the centre, two requests in one drag add up and the map jumps.
- `GTextOverflowModeFill` turns newlines into spaces.
- The watch can start before the phone's JS does, so its first message may be lost.
- JS files are bundled without a transpiler: ES5 only.

## Layout

```
src/c/main.c         watch: drawing, touch, buttons, compass
src/pkjs/index.js    phone: view, GPS, protocol
src/pkjs/tiles.js    map maths, tile cache, magnetic declination (WMM2025)
src/pkjs/quant.js    colours and bit packing
src/pkjs/png.js      PNG reader
src/pkjs/inflate.js  tiny-inflate, vendored
store/               icons, their generator and the store text
test/                run with: node test/run.js
```

The tests need only Node: no watch, no SDK, no network. `check_source.js` catches what a C
compiler would complain about first, for when the only compiler is on the other side of a
web form.

## Building

`pebble build` with SDK 4.43 or newer, or paste the files into
[CloudPebble](https://cloudpebble.repebble.com): `src/c/main.c` and the five files in
`src/pkjs`, platform emery, message keys and permissions as in `package.json`. File names
matter, `require` finds the modules by them.

If you publish a fork, give it its own UUID and its own name in `USER_AGENT` (`tiles.js`),
and be gentle with OpenTopoMap: it is run by volunteers.

## Licence

The code is under the [I DO NOT CARE LICENSE](LICENSE). Not covered by it:

- `src/pkjs/inflate.js`: [tiny-inflate](https://github.com/foliojs/tiny-inflate), MIT,
  © Devon Govett
- `test/fixtures/topo_14_3088_6430.png` and `store/frame_example.png`: map data
  © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors, SRTM; map style
  © [OpenTopoMap](https://opentopomap.org),
  [CC-BY-SA](https://creativecommons.org/licenses/by-sa/3.0/)

The declination table was computed from the World Magnetic Model 2025 (NOAA/NCEI and BGS,
public domain).

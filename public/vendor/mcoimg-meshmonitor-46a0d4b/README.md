# MCOimg im3 and im4 decoder (vendored, unmodified)

The decoder for the small pictures Channels shows (#1986): MCOimg v3
(`im3:`) and v4 (`im4:`), as MeshCore Open sends them. It is MeshMonitor's
decoder and painter, from
[Yeraze/meshmonitor](https://github.com/Yeraze/meshmonitor) at commit
`46a0d4b326a105f5ea498d6ea72a8c5f2ea81c63`, folder `src/utils/mcoImage/`.
MeshMonitor's decoders are TypeScript ports of the Dart reference codec in
[HDDen/meshcore-open](https://github.com/HDDen/meshcore-open). A v4
drawing's raster layers are v3 images, so the one file decodes both.

The file is MeshMonitor's source bundled once with esbuild (types removed,
modules joined, not minified) and committed as is: CoreScope has no build
step and does not change it.

## Licences

- `LICENSE`: BSD 3-Clause, Copyright (c) 2025, meshmonitor contributors.
- `LICENSE-meshcore-open`: MIT, Copyright (c) 2025 zjs81. Most of the
  bundled files are ports of HDDen/meshcore-open and carry this notice in
  their source; the bundle does not repeat the per-file headers.

The served file has no licence banner (esbuild drops the per-file headers,
and CoreScope does not change the file). The CoreScope server names both
licences in a `Link: <…/LICENSE>; rel="license"` header on the file itself
(`vendorLicenseLinks` in `cmd/server/main.go`), and both are served from
this folder next to it, as is this README.

## What it provides

| File | Global | Provides |
|------|--------|----------|
| `mcoimg-meshmonitor.global.js` | `window.MCOImgMeshMonitor` | `decodeV3Text`, `v3ToRgba`, `decodeV4Text`, `collectV4Captions`, `paintMcoImageV4`, `dumpV4`, `MCO_V4_DEFAULT_LIMITS`, the `McoImageV4*Error` and `McoImageV3*Error` classes |

## What it can touch

Read for #1986:

- No network (no `fetch`, `XMLHttpRequest`, `WebSocket`, `import()`), no
  storage or cookies, no `eval` or `Function`, no timers, no `postMessage`,
  no `location` or `navigator`, no `innerHTML` or other HTML sink.
- DOM: `document.createElement("canvas")` for a v4 drawing's raster layers
  (the caller can pass its own `createLayerSource`), and drawing on the 2D
  context the caller passes. Text in a drawing is drawn on the canvas with
  `fillText`, in the font family the caller passes.
- It defines one global, `MCOImgMeshMonitor`.
- It also bundles MeshCore Open's text codec (mcotxt), which a v4 drawing
  uses for its words: `decodeV4Text` reaches it through `readText` and
  `decodeMcotxtStream`. Words stored in its raw UTF-8 mode are decoded and
  drawn (at most 512 code points, `V4_LIMITS.maxTextCodePoints`); only the
  compressed mode, which needs a language model this build does not have,
  throws, and that picture then shows as damaged. CoreScope never calls the
  codec on its own.

## How CoreScope uses it

`public/channel-picture.js` adds one `<script>` tag for this file, with
its sha384 as `integrity`, on the first press of **Show picture**, never before, and never while
`channelPictures.enabled` is false. In front of it CoreScope keeps its own
limits: at most 512 characters of text, 167 bytes of payload, 256x256 and
65,536 pixels, one picture decoded at a time, a cache of the last 24
pictures, and tighter v4 limits than the decoder's own (see `V4_LIMITS`
there). A picture it cannot decode shows "Damaged picture", one in a format
it has no decoder for "Unsupported picture format", each with the original
text one press away. When this file does not load (the network, or an
integrity mismatch), the picture says that the picture viewer did not load,
nothing is cached, and the next press asks for the file again.

ESLint (`npx eslint public/*.js`) and the coverage tool (`.nycrc.json`
excludes `public/vendor/**`) leave this folder alone.

## How the file was made

Entry file `vendor/entry.ts`, with a checkout of MeshMonitor in
`meshmonitor-src/` next to the `vendor/` folder (esbuild writes these
relative paths into the bundle's comments):

```ts
export { decodeV3Text } from '../meshmonitor-src/src/utils/mcoImage/v3/decoder.js';
export { v3ToRgba } from '../meshmonitor-src/src/utils/mcoImage/v3/rgba.js';
export { decodeV4Text } from '../meshmonitor-src/src/utils/mcoImage/v4/decoder.js';
export { collectV4Captions } from '../meshmonitor-src/src/utils/mcoImage/v4/captions.js';
export { paintMcoImageV4 } from '../meshmonitor-src/src/utils/mcoImage/v4/paint.js';
export { dumpV4 } from '../meshmonitor-src/src/utils/mcoImage/v4/dump.js';
export { MCO_V4_DEFAULT_LIMITS } from '../meshmonitor-src/src/utils/mcoImage/v4/constants.js';
export {
  McoImageV4CodecError,
  McoImageV4InvalidPayloadError,
  McoImageV4UnsupportedFormatError,
  McoImageV4TooLargeError,
} from '../meshmonitor-src/src/utils/mcoImage/v4/errors.js';
export {
  McoImageV3CodecError,
  McoImageV3InvalidPayloadError,
  McoImageV3InvalidInputError,
} from '../meshmonitor-src/src/utils/mcoImage/v3/errors.js';
```

Command, run in `vendor/`:

```
npx --yes esbuild@0.25.0 entry.ts --bundle --format=iife --global-name=MCOImgMeshMonitor \
  --target=es2018 --platform=browser --charset=utf8 --legal-comments=inline \
  --outfile=mcoimg-meshmonitor.global.js
```

Rebuilt this way from that commit for #1986, the output is byte-identical
to the committed file.

SHA-256:

```
e75656424576371c968ebe43975c3c100a6ff7abbee046ffc2903ce49d07204e  mcoimg-meshmonitor.global.js
```

`test-channel-picture.js` checks the checksum. To update: check out a newer
MeshMonitor commit, rerun the command, rename this folder to the new short
hash, update the checksum here, in `test-channel-picture.js` and
`VENDOR_FILE` and `VENDOR_INTEGRITY` (its sha384) in `public/channel-picture.js`,
and the folder path in `vendorLicenseLinks` in `cmd/server/main.go`, then run
`node test-channel-picture.js` and `go test -run VendorLicenceLink ./...` in `cmd/server`.

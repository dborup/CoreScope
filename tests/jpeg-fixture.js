'use strict';
/* JPEG fixtures for the #1017 M6 station photo E2Es.
 *
 * makeJpeg draws a picture on a canvas in the page and returns the browser's
 * JPEG (no metadata). withExif splices an EXIF APP1 segment right after SOI
 * with an orientation tag, a GPS IFD (latitude/longitude) and an
 * ImageDescription carrying a marker string, so a test can tell whether any
 * of it reached an image. segments/size/hasMetadata read a JPEG's markers up
 * to the scan and its frame size, which is what the tests assert on.
 */

// makeJpeg: a w × h JPEG drawn in the page. The picture is a gradient with
// a dark band along the top edge and a red block in the top-left corner,
// so a rotation or a flip shows in the pixels (pixelAt), not only in the
// size.
async function makeJpeg(page, w, h, quality) {
  const b64 = await page.evaluate(async ([w, h, q]) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    const grad = g.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, 'rgb(40,120,200)');
    grad.addColorStop(1, 'rgb(220,200,60)');
    g.fillStyle = grad;
    g.fillRect(0, 0, w, h);
    g.fillStyle = 'rgb(10,10,10)';
    g.fillRect(0, 0, w, Math.max(1, Math.round(h / 10)));
    g.fillStyle = 'rgb(220,20,20)';
    g.fillRect(0, 0, Math.max(1, Math.round(w / 6)), Math.max(1, Math.round(h / 5)));
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', q));
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(s);
  }, [w, h, quality || 0.9]);
  return Buffer.from(b64, 'base64');
}

// makePng: a w × h PNG whose left half is fully transparent.
async function makePng(page, w, h) {
  const b64 = await page.evaluate(async ([w, h]) => {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const g = c.getContext('2d');
    g.fillStyle = 'rgb(200,30,30)';
    g.fillRect(Math.floor(w / 2), 0, w - Math.floor(w / 2), h);
    const blob = await new Promise(r => c.toBlob(r, 'image/png'));
    const buf = new Uint8Array(await blob.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
    return btoa(s);
  }, [w, h]);
  return Buffer.from(b64, 'base64');
}

// exifSegment builds a little-endian EXIF APP1: IFD0 with ImageDescription
// (marker), Orientation and a GPS IFD pointer; the GPS IFD holds
// GPSLatitudeRef/GPSLatitude/GPSLongitudeRef/GPSLongitude.
function exifSegment(opts) {
  const marker = Buffer.from((opts.marker || 'CORESCOPE-GPS-MARKER') + '\0', 'ascii');
  const orientation = opts.orientation || 1;
  const ifd0Count = 3, gpsCount = 4;
  const ifd0At = 8;
  const ifd0Size = 2 + ifd0Count * 12 + 4;
  const gpsAt = ifd0At + ifd0Size;
  const gpsSize = 2 + gpsCount * 12 + 4;
  const descAt = gpsAt + gpsSize;
  const latAt = descAt + marker.length;
  const lonAt = latAt + 24;
  const tiff = Buffer.alloc(lonAt + 24);
  tiff.write('II', 0, 'ascii');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(ifd0At, 4);
  let p = ifd0At;
  const entry = (tag, type, count, value) => {
    tiff.writeUInt16LE(tag, p); tiff.writeUInt16LE(type, p + 2); tiff.writeUInt32LE(count, p + 4);
    if (type === 3 && count === 1) tiff.writeUInt16LE(value, p + 8);
    else if (type === 2 && count <= 4) tiff.write(value, p + 8, 'ascii');
    else tiff.writeUInt32LE(value, p + 8);
    p += 12;
  };
  tiff.writeUInt16LE(ifd0Count, p); p += 2;
  entry(0x010e, 2, marker.length, descAt); // ImageDescription
  entry(0x0112, 3, 1, orientation); // Orientation
  entry(0x8825, 4, 1, gpsAt); // GPS IFD
  tiff.writeUInt32LE(0, p); p += 4;
  tiff.writeUInt16LE(gpsCount, p); p += 2;
  entry(0x0001, 2, 2, 'N\0');
  entry(0x0002, 5, 3, latAt);
  entry(0x0003, 2, 2, 'E\0');
  entry(0x0004, 5, 3, lonAt);
  tiff.writeUInt32LE(0, p);
  marker.copy(tiff, descAt);
  const rational = (at, vals) => vals.forEach((v, i) => { tiff.writeUInt32LE(v[0], at + i * 8); tiff.writeUInt32LE(v[1], at + i * 8 + 4); });
  rational(latAt, [[55, 1], [40, 1], [3412, 100]]);
  rational(lonAt, [[12, 1], [34, 1], [1234, 100]]);
  const body = Buffer.concat([Buffer.from('Exif\0\0', 'binary'), tiff]);
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0xffe1, 0);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}

// withExif puts the EXIF segment right after SOI.
function withExif(jpeg, opts) {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('not a JPEG');
  return Buffer.concat([jpeg.subarray(0, 2), exifSegment(opts || {}), jpeg.subarray(2)]);
}

// segments lists the markers before the scan: [{marker, length}].
function segments(jpeg) {
  const out = [];
  if (!(jpeg[0] === 0xff && jpeg[1] === 0xd8)) throw new Error('not a JPEG');
  let i = 2;
  while (i + 4 <= jpeg.length) {
    if (jpeg[i] !== 0xff) throw new Error('bad marker at ' + i);
    const m = jpeg[i + 1];
    if (m === 0xff) { i++; continue; }
    const len = jpeg.readUInt16BE(i + 2);
    out.push({ marker: m, length: len, at: i });
    if (m === 0xda) break;
    i += 2 + len;
  }
  return out;
}

// size is the frame size from the first SOFn.
function size(jpeg) {
  for (const s of segments(jpeg)) {
    if (s.marker >= 0xc0 && s.marker <= 0xcf && s.marker !== 0xc4 && s.marker !== 0xc8 && s.marker !== 0xcc) {
      return { height: jpeg.readUInt16BE(s.at + 5), width: jpeg.readUInt16BE(s.at + 7) };
    }
  }
  return null;
}

// hasMetadata: any APPn other than a bare JFIF APP0, a COM segment, or the
// bytes of the EXIF header, the GPS marker or an XMP namespace anywhere.
// opts.allowIcc lets an APP2 ICC_PROFILE through: Chromium's canvas encoder
// writes its sRGB profile there (colour data, nothing about the photo or
// its place); the server's re-encode drops it too.
function hasMetadata(jpeg, marker, opts) {
  const allowIcc = !!(opts && opts.allowIcc);
  const icc = (s) => s.marker === 0xe2 && jpeg.toString('binary', s.at + 4, s.at + 16) === 'ICC_PROFILE\0';
  const bad = segments(jpeg).filter(s => ((s.marker >= 0xe1 && s.marker <= 0xef) && !(allowIcc && icc(s))) || s.marker === 0xfe);
  if (bad.length) return 'segment 0x' + bad[0].marker.toString(16);
  for (const needle of ['Exif\0', marker || 'CORESCOPE-GPS-MARKER', 'http://ns.adobe.com/xap/']) {
    if (jpeg.indexOf(Buffer.from(needle, 'binary')) >= 0) return 'bytes ' + JSON.stringify(needle);
  }
  return '';
}

// pixelAt decodes an image in the page and reads [r, g, b] at the fraction
// (fx, fy) of its size.
function pixelAt(page, buf, fx, fy, type) {
  return page.evaluate(async ([b64, fx, fy, type]) => {
    const bin = atob(b64), bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const bmp = await createImageBitmap(new Blob([bytes], { type }));
    const c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height;
    const g = c.getContext('2d');
    g.drawImage(bmp, 0, 0);
    return Array.from(g.getImageData(Math.floor(bmp.width * fx), Math.floor(bmp.height * fy), 1, 1).data).slice(0, 3);
  }, [buf.toString('base64'), fx, fy, type || 'image/jpeg']);
}

// isRed: the fixture's corner block after a JPEG round trip.
const isRed = (px) => px[0] > 150 && px[1] < 90 && px[2] < 90;

module.exports = { makeJpeg, makePng, exifSegment, withExif, segments, size, hasMetadata, pixelAt, isRed };

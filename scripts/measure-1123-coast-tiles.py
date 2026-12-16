#!/usr/bin/env python3
"""#1123 M0: coast / inland / sea-only tile shares per zoom and buffer.

Measurement only; nothing in the server reads this. Usage, from the repo
root (needs numpy):

    python3 scripts/measure-1123-coast-tiles.py . > shares.md

Land proxy: internal/dagi/dagi/dagi-region.json (DAGI regions, 60 m
Douglas-Peucker, islets >= 1000 m2; lakes lie inside the regions). The
DHM package embeds no Danish land polygon: internal/dhm/foreign_land.txt
is foreign land with Danish land AND sea subtracted, so it has no Danish
coastline. Raster: z18 Web Mercator cells (81-90 m in Denmark) over the z8
tiles that meet dhm.Coverage. "Fetched today" is every tile meeting
Coverage, minus, from z12 on, the z12 tiles of OrthoForeignMask
(approximated: a z12 tile with no cell centre inside RasterExtent and off
foreign_land.txt). The buffer is an octagon dilation of the land raster.
Per fetched tile: inland = every cell in land+buffer, sea-only = no cell
in it, coast = the rest.
"""

import json, math, sys
import numpy as np

REPO = sys.argv[1]
Z = 18
N = 2 ** Z
COV = dict(S=54.4265, W=7.99125, N=57.778, E=15.5995)
EXT = (440000, 6048000, 894000, 6404000)

def tx(lon, n): return (lon + 180) / 360 * n
def ty(lat, n):
    p = np.radians(lat)
    return (1 - np.log(np.tan(p) + 1 / np.cos(p)) / math.pi) / 2 * n

# grid aligned to z8 tiles
x8a, x8b = int(math.floor(tx(COV['W'], 256))), int(math.floor(tx(COV['E'], 256)))
y8a, y8b = int(math.floor(ty(COV['N'], 256))), int(math.floor(ty(COV['S'], 256)))
S8 = 2 ** (Z - 8)
X0, Y0 = x8a * S8, y8a * S8
COLS, ROWS = (x8b - x8a + 1) * S8, (y8b - y8a + 1) * S8
print(f"grid z8 x{x8a}-{x8b} y{y8a}-{y8b}: {COLS}x{ROWS} z18 cells", file=sys.stderr)

def raster(edges):
    """edges: array (k,4) x0,y0,x1,y1 in cell coords. even-odd fill of cell centres."""
    e = np.asarray(edges, dtype=np.float64)
    ylo, yhi = np.minimum(e[:, 1], e[:, 3]), np.maximum(e[:, 1], e[:, 3])
    order = np.argsort(ylo); e, ylo, yhi = e[order], ylo[order], yhi[order]
    out = np.zeros((ROWS, COLS), dtype=bool)
    for r in range(ROWS):
        yc = r + 0.5
        hi = np.searchsorted(ylo, yc, side='right')
        sel = e[:hi][(yhi[:hi] > yc)]
        sel = sel[(sel[:, 1] > yc) != (sel[:, 3] > yc)]
        if len(sel) == 0: continue
        xs = sel[:, 0] + (yc - sel[:, 1]) * (sel[:, 2] - sel[:, 0]) / (sel[:, 3] - sel[:, 1])
        xs.sort()
        d = np.zeros(COLS + 1, dtype=np.int32)
        a = np.clip(np.ceil(xs[0::2] - 0.5).astype(int), 0, COLS)
        b = np.clip(np.ceil(xs[1::2] - 0.5).astype(int), 0, COLS)
        np.add.at(d, a, 1); np.add.at(d, b, -1)
        out[r] = np.cumsum(d[:-1]) > 0
    return out

def ring_edges(lons, lats):
    x = tx(np.asarray(lons), N) - X0
    y = ty(np.asarray(lats), N) - Y0
    return np.stack([x, y, np.roll(x, -1), np.roll(y, -1)], axis=1)

# --- DAGI land
d = json.load(open(f"{REPO}/internal/dagi/dagi/dagi-region.json"))
q = d['quantum']; E = []
for f in d['features']:
    for r in f['rings']:
        v = np.cumsum(np.asarray(r, dtype=np.int64).reshape(-1, 2), axis=0) * q
        E.append(ring_edges(v[:, 0], v[:, 1]))
land = raster(np.concatenate(E))

# --- UTM32 (ETRS89), numpy port of scripts/build-dagi.py UTM32
a_, invf = 6378137.0, 298.257222101
f_ = 1 / invf; n_ = f_ / (2 - f_); n2, n3, n4 = n_*n_, n_**3, n_**4
e_ = math.sqrt(f_ * (2 - f_)); k0 = 0.9996; lon0 = math.radians(9)
kA = k0 * a_ / (1 + n_) * (1 + n2/4 + n4/64)
alpha = (n_/2 - 2*n2/3 + 5*n3/16 + 41*n4/180, 13*n2/48 - 3*n3/5 + 557*n4/1440, 61*n3/240 - 103*n4/140, 49561*n4/161280)
beta = (n_/2 - 2*n2/3 + 37*n3/96 - n4/360, n2/48 + n3/15 - 437*n4/1440, 17*n3/480 - 37*n4/840, 4397*n4/161280)
def fwd(lat, lon):
    phi, dl = np.radians(lat), np.radians(lon) - lon0
    t = np.sinh(np.arctanh(np.sin(phi)) - e_*np.arctanh(e_*np.sin(phi)))
    xi = np.arctan2(t, np.cos(dl)); eta = np.arctanh(np.sin(dl)/np.sqrt(1+t*t))
    x, y = eta.copy(), xi.copy()
    for j, a in enumerate(alpha):
        k = 2*(j+1); x += a*np.cos(k*xi)*np.sinh(k*eta); y += a*np.sin(k*xi)*np.cosh(k*eta)
    return 500000 + kA*x, kA*y
def inv(e, n):
    xi = n / kA; eta = (e - 500000) / kA; xp, ep = xi.copy(), eta.copy()
    for j, b in enumerate(beta):
        k = 2*(j+1); xp -= b*np.sin(k*xi)*np.cosh(k*eta); ep -= b*np.cos(k*xi)*np.sinh(k*eta)
    chi = np.arcsin(np.sin(xp)/np.cosh(ep)); phi = chi
    for _ in range(12):
        s = e_*np.sin(phi)
        phi = 2*np.arctan(np.tan(math.pi/4+chi/2)*((1+s)/(1-s))**(e_/2)) - math.pi/2
    return np.degrees(phi), np.degrees(lon0 + np.arctan2(np.sinh(ep), np.cos(xp)))

# --- foreign land (EPSG:25832)
E = []
for line in open(f"{REPO}/internal/dhm/foreign_land.txt"):
    fl = line.split()
    if not fl or fl[0] != 'ring': continue
    pts = np.array([[float(c) for c in p.split(',')] for p in fl[1:]])
    la, lo = inv(pts[:, 0], pts[:, 1])
    E.append(ring_edges(lo, la))
foreign = raster(np.concatenate(E))

# covered = in RasterExtent and not foreign (cell centres)
cols = np.arange(COLS) + X0 + 0.5; rows = np.arange(ROWS) + Y0 + 0.5
lon = cols / N * 360 - 180
lat = np.degrees(np.arctan(np.sinh(math.pi * (1 - 2 * rows / N))))
LA, LO = np.meshgrid(lat, lon, indexing='ij')
EE, NN = fwd(LA, LO)
inext = (EE >= EXT[0]) & (EE <= EXT[2]) & (NN >= EXT[1]) & (NN <= EXT[3])
covered = inext & ~foreign
del EE, NN, LO
cell_m = 40075016.686 / N * np.cos(np.radians(lat))  # per row
print(f"cell size {cell_m.min():.1f}-{cell_m.max():.1f} m; land cells {land.sum()}", file=sys.stderr)
CELL = float(np.median(cell_m))

def boxdil(m, ry, rx):
    I = np.zeros((m.shape[0]+1, m.shape[1]+1), dtype=np.int32)
    I[1:, 1:] = m.astype(np.int32).cumsum(0).cumsum(1)
    H, W = m.shape
    r0 = np.clip(np.arange(H) - ry, 0, H); r1 = np.clip(np.arange(H) + ry + 1, 0, H)
    c0 = np.clip(np.arange(W) - rx, 0, W); c1 = np.clip(np.arange(W) + rx + 1, 0, W)
    s = I[r1][:, c1] - I[r0][:, c1] - I[r1][:, c0] + I[r0][:, c0]
    return s > 0
def dilate(m, B):
    r = int(round(B / CELL))
    if r == 0: return m
    a = max(0, int(round(r * 0.4142)))
    c = int(round(r * 0.7071))
    return boxdil(m, r, a) | boxdil(m, a, r) | boxdil(m, c, c)  # octagon

def blocks(m, s, how):
    v = m.reshape(ROWS // s, s, COLS // s, s)
    return v.any(axis=(1, 3)) if how == 'any' else v.all(axis=(1, 3))

# Tiles meeting Coverage at zoom z (Leaflet bounds), as a mask over block grid
def in_cov(z):
    n = 2 ** z; s = 2 ** (Z - z)
    xa, xb = int(math.floor(tx(COV['W'], n))), int(math.floor(tx(COV['E'], n)))
    ya, yb = int(math.floor(ty(COV['N'], n))), int(math.floor(ty(COV['S'], n)))
    gx = np.arange(COLS // s) + X0 // s; gy = np.arange(ROWS // s) + Y0 // s
    return ((gy >= ya) & (gy <= yb))[:, None] & ((gx >= xa) & (gx <= xb))[None, :]

cov12 = blocks(covered, 2 ** (Z - 12), 'any')  # z12 tile has a covered cell -> not foreign-masked
zooms = [8, 9, 10, 11, 12, 13, 14, 15, 16]
res = {}
for B in [0, 100, 250, 500, 1000, 1500]:
    lb = dilate(land, B)
    for z in zooms:
        s = 2 ** (Z - z)
        fetched = in_cov(z)
        if z >= 12:
            k = 2 ** (z - 12)
            fetched &= np.repeat(np.repeat(cov12, k, 0), k, 1)
        anyl, alll = blocks(lb, s, 'any'), blocks(lb, s, 'all')
        nf = int(fetched.sum())
        inland = int((fetched & alll).sum()); sea = int((fetched & ~anyl).sum())
        res[(B, z)] = (nf, inland, nf - inland - sea, sea)
print("| buffer | zoom | tiles fetched today | inland (pass-through) | coast (decode) | sea-only (skip) |")
print("|---:|---:|---:|---:|---:|---:|")
for (B, z), (nf, i, c, s) in res.items():
    print(f"| {B} m | z{z} | {nf} | {i} ({100*i/nf:.1f} %) | {c} ({100*c/nf:.1f} %) | {s} ({100*s/nf:.1f} %) |")

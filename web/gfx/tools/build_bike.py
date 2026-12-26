"""Sculpts the superbike and the helmet, and packs them for the game.

    python3 build_bike.py ../assets

Every part is a solid described by distance functions (panels as thin
shells cut to an outline, castings as rounded unions, and so on), meshed,
thinned out to a triangle budget and given baked ambient occlusion. Parts
that move together are packed together, so a bike is a handful of draws.
Out comes `bike.bin`; src/bike.js knows the layout and the surface codes.

Bike space: +x right, +y up, -z forward, metres, tyres on y = 0.
Needs numpy, scipy, scikit-image and fast-simplification.
"""

import json
import struct
import sys
from concurrent.futures import ProcessPoolExecutor

import numpy as np
from scipy.interpolate import CubicSpline, PchipInterpolator
from scipy.ndimage import map_coordinates

# Rig points; keep in step with bike.js.
R_WHEEL = 0.325
FRONT = np.array([0, R_WHEEL, -0.72])
REAR = np.array([0, R_WHEEL, 0.7])
HEAD = np.array([0, 0.98, -0.5])
PIVOT = np.array([0, 0.47, 0.06])
RAKE = (HEAD - FRONT) / np.linalg.norm(HEAD - FRONT)
R_RIM = 0.216

# Surface kinds the shader treats specially (bike.js SURFACE).
PLAIN, PAINT, CARBON, HEADLIGHT, TAILLIGHT, TYRE, DISC, SEAT, LCD, HEAT, FINS, CHAIN, GLASS, HELMET, VISOR = range(15)

#            colour (linear)        rough metal coat kind
MAT = {
    "paint": ((1, 1, 1), 0.3, 0.25, 1.0, PAINT),
    "carbon": ((0.03, 0.03, 0.032), 0.35, 0.1, 1.0, CARBON),
    "alloy": ((0.42, 0.43, 0.45), 0.34, 1.0, 0.0, PLAIN),
    "machined": ((0.62, 0.63, 0.65), 0.2, 1.0, 0.0, PLAIN),
    "frame": ((0.09, 0.092, 0.1), 0.38, 0.85, 0.3, PLAIN),
    "black": ((0.012, 0.012, 0.014), 0.5, 0.0, 0.0, PLAIN),
    "rubber": ((0.014, 0.014, 0.015), 0.85, 0.0, 0.0, PLAIN),
    "engine": ((0.035, 0.036, 0.04), 0.42, 0.75, 0.0, PLAIN),
    "cover": ((0.1, 0.085, 0.06), 0.3, 0.95, 0.3, PLAIN),
    "gold": ((0.72, 0.44, 0.1), 0.2, 1.0, 0.2, PLAIN),
    "anod": ((0.02, 0.02, 0.024), 0.26, 0.8, 0.5, PLAIN),
    "caliper": ((0.62, 0.34, 0.06), 0.3, 0.7, 0.5, PLAIN),
    "rim": ((0.02, 0.02, 0.023), 0.3, 0.65, 0.7, PLAIN),
    "titan": ((0.46, 0.43, 0.4), 0.3, 1.0, 0.0, HEAT),
    "disc": ((0.5, 0.5, 0.52), 0.32, 1.0, 0.0, DISC),
    "spring": ((0.75, 0.52, 0.02), 0.3, 0.1, 0.7, PLAIN),
    "seat": ((0.018, 0.018, 0.02), 0.8, 0.0, 0.0, SEAT),
    "tyre": ((0.022, 0.022, 0.023), 0.8, 0.0, 0.0, TYRE),
    "headlight": ((1, 1, 1), 0.1, 0.0, 1.0, HEADLIGHT),
    "lens": ((0.01, 0.011, 0.014), 0.05, 0.3, 1.0, PLAIN),
    "taillight": ((0.25, 0.0, 0.0), 0.12, 0.0, 1.0, TAILLIGHT),
    "lcd": ((0.01, 0.01, 0.01), 0.1, 0.0, 1.0, LCD),
    "fins": ((0.05, 0.052, 0.056), 0.55, 0.7, 0.0, FINS),
    "chain": ((0.3, 0.27, 0.2), 0.4, 1.0, 0.0, CHAIN),
    "glass": ((0.02, 0.022, 0.026), 0.03, 0.0, 1.0, GLASS),
    "helmet": ((1, 1, 1), 0.2, 0.05, 1.0, HELMET),
    "visor": ((0.012, 0.013, 0.018), 0.04, 0.85, 1.0, VISOR),
    "cloth": ((0.02, 0.02, 0.022), 0.9, 0.0, 0.0, PLAIN),
}

# --------------------------------------------------- distance functions --
# Every shape is a function of (x, y, z) grids that broadcast.

length = lambda *a: np.sqrt(sum(v * v for v in a))


def smax(a, b, k):
    h = np.maximum(k - np.abs(a - b), 0) / k
    return np.maximum(a, b) + h * h * k * 0.25


def smin(a, b, k):
    return -smax(-a, -b, k)


def curve(*pts):
    """A smooth function through (at, value) points, flat outside them."""
    p = np.array(sorted(pts), float)
    f = PchipInterpolator(p[:, 0], p[:, 1])
    return lambda t: f(np.clip(t, p[0, 0], p[-1, 0]))


def spline(pts, n=10, closed=False):
    """Dense points along a smooth path through pts."""
    p = np.array(pts, float)
    if closed:
        p = np.r_[p, p[:1]]
    t = np.r_[0, np.cumsum(np.linalg.norm(np.diff(p, axis=0), axis=1) ** 0.5)]
    s = CubicSpline(t, p, bc_type="periodic" if closed else "natural")
    q = s(np.linspace(0, t[-1], (len(p) - 1) * n + 1))
    return q[:-1] if closed else q


def poly(pts, u, v):
    """Signed distance to a closed polygon in the (u, v) plane."""
    p = np.array(pts, float)
    d = np.full(np.broadcast(u, v).shape, 1e9)
    s = np.ones(d.shape)
    for a, b in zip(p, np.roll(p, 1, 0)):
        e = b - a
        wu, wv = u - a[0], v - a[1]
        t = np.clip((wu * e[0] + wv * e[1]) / (e @ e), 0, 1)
        d = np.minimum(d, (wu - e[0] * t) ** 2 + (wv - e[1] * t) ** 2)
        c1, c2, c3 = v >= a[1], v < b[1], e[0] * wv > e[1] * wu
        s = np.where((c1 & c2 & c3) | (~c1 & ~c2 & ~c3), -s, s)
    return s * np.sqrt(d)


def soft(pts, r=0.012):
    """A polygon with its corners rounded off, as dense points."""
    p = np.array(pts, float)
    out = []
    for a, b, c in zip(np.roll(p, 1, 0), p, np.roll(p, -1, 0)):
        u, v = a - b, c - b
        lu, lv = np.linalg.norm(u), np.linalg.norm(v)
        k = min(r, lu * 0.45, lv * 0.45)
        s, e = b + u / lu * k, b + v / lv * k
        for t in np.linspace(0, 1, 5):
            out.append((1 - t) ** 2 * s + 2 * t * (1 - t) * b + t * t * e)
    return np.array(out)


def capsule(a, b, r0, r1=None):
    a, b = np.array(a, float), np.array(b, float)
    r1 = r0 if r1 is None else r1
    d = b - a
    L = d @ d

    def f(x, y, z):
        px, py, pz = x - a[0], y - a[1], z - a[2]
        t = np.clip((px * d[0] + py * d[1] + pz * d[2]) / L, 0, 1)
        return length(px - d[0] * t, py - d[1] * t, pz - d[2] * t) - (r0 + (r1 - r0) * t)

    return f


def cyl(a, b, r, bevel=0.002, r1=None):
    """A flat-ended cylinder (or cone) with bevelled rims."""
    a, b = np.array(a, float), np.array(b, float)
    d = b - a
    L = np.linalg.norm(d)
    d = d / L

    def f(x, y, z):
        px, py, pz = x - a[0], y - a[1], z - a[2]
        t = px * d[0] + py * d[1] + pz * d[2]
        q = length(px - d[0] * t, py - d[1] * t, pz - d[2] * t)
        rr = r if r1 is None else r + (r1 - r) * np.clip(t / L, 0, 1)
        u, v = q - rr + bevel, np.abs(t - L / 2) - L / 2 + bevel
        return np.minimum(np.maximum(u, v), 0) + length(np.maximum(u, 0), np.maximum(v, 0)) - bevel

    return f


def box(c, h, r=0.004, rx=0.0, ry=0.0, rz=0.0):
    c, h = np.array(c, float), np.array(h, float)

    def f(x, y, z):
        x, y, z = x - c[0], y - c[1], z - c[2]
        for ang, w in ((rz, 2), (ry, 1), (rx, 0)):
            if ang:
                s, k = np.sin(ang), np.cos(ang)
                if w == 0:
                    y, z = k * y + s * z, -s * y + k * z
                elif w == 1:
                    x, z = k * x - s * z, s * x + k * z
                else:
                    x, y = k * x + s * y, -s * x + k * y
        u, v, w_ = np.abs(x) - h[0] + r, np.abs(y) - h[1] + r, np.abs(z) - h[2] + r
        return length(np.maximum(u, 0), np.maximum(v, 0), np.maximum(w_, 0)) + np.minimum(np.maximum(np.maximum(u, v), w_), 0) - r

    return f


def ell(c, r):
    def f(x, y, z):
        u = (x - c[0]) / r[0], (y - c[1]) / r[1], (z - c[2]) / r[2]
        k0 = length(*u)
        k1 = length(u[0] / r[0], u[1] / r[1], u[2] / r[2])
        return k0 * (k0 - 1) / np.maximum(k1, 1e-6)

    return f


def tube(pts, r):
    p = np.array(pts, float)
    r = np.broadcast_to(np.asarray(r, float), (len(p),))
    segs = [capsule(p[i], p[i + 1], r[i], r[i + 1]) for i in range(len(p) - 1)]

    def f(x, y, z):
        d = segs[0](x, y, z)
        for s in segs[1:]:
            d = np.minimum(d, s(x, y, z))
        return d

    return f


def union(*fs, k=0.0):
    def f(x, y, z):
        d = fs[0](x, y, z)
        for g in fs[1:]:
            d = smin(d, g(x, y, z), k) if k else np.minimum(d, g(x, y, z))
        return d

    return f


def cut(a, *bs, k=0.003):
    def f(x, y, z):
        d = a(x, y, z)
        for b in bs:
            d = smax(d, -b(x, y, z), k)
        return d

    return f


def both(a, b, k=0.003):
    return lambda x, y, z: smax(a(x, y, z), b(x, y, z), k)


def mirror(a):
    return lambda x, y, z: a(np.abs(x), y, z)


def plate(pts, x0, x1, r=0.003, round_=0.012):
    """An outline in the (z, y) plane pushed out from x0 to x1; either may be
    a function of (y, z)."""
    p = soft(pts, round_) if round_ else np.array(pts)

    def f(x, y, z):
        a = x0(y, z) if callable(x0) else x0
        b = x1(y, z) if callable(x1) else x1
        u, v = poly(p, z, y) + r, np.maximum(a - x, x - b) + r
        return np.minimum(np.maximum(u, v), 0) + length(np.maximum(u, 0), np.maximum(v, 0)) - r

    return f


# -------------------------------------------------------------- meshes --


class Part:
    def __init__(self, group, mat, v, f, far=0.16, crease=38):
        self.group, self.mat, self.v, self.f, self.far, self.crease = group, mat, v, f, far, crease


def solid(f, lo, hi, res=0.004, tris=2000, pad=3):
    from skimage.measure import marching_cubes
    import fast_simplification

    lo, hi = np.array(lo, float) - res * pad, np.array(hi, float) + res * pad
    n = np.ceil((hi - lo) / res).astype(int) + 1
    ax = [(lo[i] + np.arange(n[i]) * res).astype(np.float32) for i in range(3)]
    d = f(ax[0][:, None, None], ax[1][None, :, None], ax[2][None, None, :])
    d = np.broadcast_to(d, n).astype(np.float32)
    v, t, _, _ = marching_cubes(d, 0.0)
    v = v * res + lo
    t = t[:, ::-1]
    # Orient outwards: the volume must come out positive.
    if np.einsum("ij,ij->i", v[t[:, 0]], np.cross(v[t[:, 1]], v[t[:, 2]])).sum() < 0:
        t = t[:, ::-1]
    if len(t) > tris:
        v, t = fast_simplification.simplify(v.astype(np.float32), t.astype(np.int32), target_count=tris, agg=4)
    return np.asarray(v, float), np.asarray(t, int)


def sweep(pts, r, n=8, caps=True):
    p = np.array(pts, float)
    r = np.broadcast_to(np.asarray(r, float), (len(p),))
    t = np.gradient(p, axis=0)
    t /= np.linalg.norm(t, axis=1, keepdims=True)
    ref = np.eye(3)[np.argmin(np.ptp(p, 0))]
    a = np.cross(t, ref)
    a /= np.maximum(np.linalg.norm(a, axis=1, keepdims=True), 1e-9)
    b = np.cross(t, a)
    k = np.arange(n) / n * 2 * np.pi
    v = p[:, None] + r[:, None, None] * (a[:, None] * np.cos(k)[None, :, None] + b[:, None] * np.sin(k)[None, :, None])
    v = v.reshape(-1, 3)
    f = []
    for i in range(len(p) - 1):
        for j in range(n):
            q = [i * n + j, i * n + (j + 1) % n, (i + 1) * n + j, (i + 1) * n + (j + 1) % n]
            f += [[q[0], q[1], q[2]], [q[1], q[3], q[2]]]
    if caps:
        m = len(v)
        v = np.r_[v, p[:1], p[-1:]]
        e = (len(p) - 1) * n
        for j in range(n):
            f += [[m, (j + 1) % n, j], [m + 1, e + j, e + (j + 1) % n]]
    f = np.array(f)
    if np.einsum("ij,ij->i", v[f[:, 0]] - p[0], np.cross(v[f[:, 1]] - p[0], v[f[:, 2]] - p[0])).sum() < 0:
        f = f[:, ::-1]
    return v, f


def lathe(profile, c, n=64):
    """Revolves (x, r) points, listed so the outside is on their left, about
    the axle through c."""
    p = np.array(profile, float)
    a = np.arange(n) / n * 2 * np.pi
    v = np.stack([np.tile(p[:, 0], n), (np.cos(a)[:, None] * p[:, 1]).ravel(), (np.sin(a)[:, None] * p[:, 1]).ravel()], 1) + c
    m = len(p)
    f = []
    for i in range(n):
        for j in range(m - 1):
            q = [i * m + j, i * m + j + 1, (i + 1) % n * m + j, (i + 1) % n * m + j + 1]
            f += [[q[0], q[1], q[2]], [q[1], q[3], q[2]]]
    f = np.array(f)
    return v, f


# --------------------------------------------------------- the bodywork --

# The ridge that runs from the nose along the flank, and the half width of
# the bodywork on it; the panels fall away above and below.
ridge = curve((-0.95, 0.775), (-0.8, 0.79), (-0.6, 0.765), (-0.35, 0.7), (-0.1, 0.665), (0.15, 0.66))
girth = curve((-0.95, 0.016), (-0.9, 0.06), (-0.82, 0.118), (-0.72, 0.162), (-0.6, 0.19), (-0.45, 0.208), (-0.3, 0.214), (-0.1, 0.2), (0.15, 0.165))


def flank(y, z):
    d = y - ridge(z)
    up, dn = np.maximum(d, 0), np.maximum(-d, 0)
    return girth(z) - 0.32 * up - 1.1 * up * up - 0.05 * dn - 0.16 * dn * dn


def belly(y, z):
    """The lower cowl: tucked in under the flank and drawn to a keel."""
    w = curve((0.08, 0.02), (0.13, 0.075), (0.2, 0.128), (0.3, 0.165), (0.42, 0.183), (0.6, 0.19))(y)
    return w * curve((-0.55, 0.86), (-0.4, 0.97), (-0.2, 1.0), (0.0, 0.94), (0.15, 0.8))(z)


def shell(w, t=0.007):
    return (lambda y, z: w(y, z) - t), w


nose_top = curve((-0.95, 0.785), (-0.9, 0.82), (-0.82, 0.868), (-0.72, 0.915), (-0.6, 0.955), (-0.48, 0.972))
nose_bot = curve((-0.95, 0.765), (-0.9, 0.745), (-0.82, 0.718), (-0.7, 0.7), (-0.55, 0.69), (-0.48, 0.68))


def nose_solid(x, y, z):
    w = np.abs(x) - flank(y, z)
    top = y - nose_top(z) + 0.9 * x * x
    bot = nose_bot(z) - y - 0.35 * np.abs(x)
    d = smax(w, top, 0.045)
    d = smax(d, bot, 0.02)
    return smax(d, -0.94 - z, 0.012) * 0.85


def eye(grow=0.0):
    """A headlight: a slanting slit from the tip back along the brow."""
    o = soft([(-0.925, 0.772), (-0.79, 0.8), (-0.735, 0.842), (-0.765, 0.852), (-0.9, 0.803)], 0.01)

    def f(x, y, z):
        return np.maximum(poly(o, z, y) - grow, 0.028 - np.abs(x))

    return f


def intake(x, y, z):
    return np.maximum(np.maximum(length(x / 1.5, (y - 0.762)) - 0.019, z + 0.86), -1 - z)


def nose(x, y, z):
    o = nose_solid(x, y, z)
    d = smax(o, -(o + 0.008), 0.002)
    # Open at the back and below, where the forks and the dash sit.
    d = np.maximum(d, z + 0.5 + 0.25 * np.maximum(0.9 - y, 0))
    d = np.maximum(d, -np.maximum(nose_bot(z) + 0.012 - y, -0.68 - z))
    # Mouth and headlight sockets, a scoop line under the brow.
    d = smax(d, -intake(x, y, z), 0.004)
    d = smax(d, -eye()(x, y, z), 0.003)
    # The screen sits on a ledge.
    lip = np.maximum(np.maximum(y - nose_top(z) + 0.004, 0) * 0 + np.abs(x) - 0.085 - 0.12 * (z + 0.78), -0.79 - z)
    return smax(d, -np.maximum(lip, 0.9 - y), 0.004)


def screen(x, y, z):
    top = curve((-0.82, 0.86), (-0.76, 0.925), (-0.68, 1.005), (-0.58, 1.07), (-0.5, 1.1))(z)
    w = curve((-0.82, 0.07), (-0.72, 0.125), (-0.6, 0.15), (-0.48, 0.145))(z)
    o = smax(y - top + 3.2 * x * x, np.abs(x) - w + 0.18 * np.maximum(y - 0.95, 0), 0.09) * 0.75
    d = np.maximum(o, -(o + 0.0045))
    d = np.maximum(d, nose_top(z) - 0.9 * x * x - 0.012 - y)
    return np.maximum(d, z + 0.505 - 0.35 * np.maximum(1.06 - y, 0) * 0 + 6 * x * x * 0.3)


SIDE = [(-0.66, 0.79), (-0.5, 0.83), (-0.36, 0.86), (-0.24, 0.835), (-0.1, 0.735), (0.055, 0.6), (0.07, 0.585), (-0.08, 0.575), (-0.2, 0.55), (-0.3, 0.5), (-0.37, 0.455), (-0.42, 0.425), (-0.47, 0.455), (-0.525, 0.54), (-0.585, 0.655)]
GILL = [(-0.36, 0.745), (-0.17, 0.665), (-0.12, 0.632), (-0.16, 0.622), (-0.3, 0.655), (-0.39, 0.7)]
LOWER = [(-0.455, 0.44), (-0.4, 0.4), (-0.31, 0.465), (-0.2, 0.515), (-0.08, 0.545), (0.0, 0.52), (-0.03, 0.42), (0.03, 0.3), (0.16, 0.2), (0.17, 0.08), (-0.36, 0.08), (-0.45, 0.3)]


def side_panel(x, y, z):
    a, b = shell(flank)
    d = plate(SIDE, a, b, 0.0025, 0.02)(x, y, z)
    return smax(d, -poly(soft(GILL, 0.02), z, y), 0.004)


def lower_panel(x, y, z):
    keel = curve((-0.45, 0.24), (-0.36, 0.165), (-0.2, 0.135), (0.0, 0.14), (0.17, 0.175))(z)
    o = smax(np.abs(x) - belly(y, z), keel - y + 0.35 * np.abs(x) * 0, 0.05)
    d = smax(o, -(o + 0.007), 0.002)
    d = smax(d, poly(soft(LOWER, 0.02), z, y), 0.004)
    # A slash of a vent low on the side.
    v = soft([(-0.26, 0.36), (-0.09, 0.42), (-0.075, 0.395), (-0.24, 0.32)], 0.012)
    v2 = soft([(-0.24, 0.29), (-0.07, 0.355), (-0.055, 0.33), (-0.22, 0.25)], 0.012)
    return smax(smax(d, -np.maximum(poly(v, z, y), 0.05 - np.abs(x)), 0.004), -np.maximum(poly(v2, z, y), 0.05 - np.abs(x)), 0.004)


def liner(x, y, z):
    """Dark inner skin, seen through the vents."""
    w = lambda y, z: np.minimum(flank(y, z), np.where(y < 0.5, belly(y, z), 9)) - 0.03
    o = [(-0.45, 0.8), (-0.25, 0.79), (-0.03, 0.62), (-0.06, 0.3), (0.05, 0.19), (-0.33, 0.18), (-0.42, 0.42), (-0.5, 0.6)]
    return plate(o, lambda y, z: w(y, z) - 0.006, w, 0.002, 0.03)(np.abs(x), y, z)


def winglet(x, y, z):
    x = np.abs(x)
    # Two stacked planes joined by an end plate.
    s = np.clip((x - 0.17) / 0.095, 0, 1)
    le = -0.735 + 0.06 * s
    def plane(y0, c):
        yy = y0 - 0.035 * s
        t = np.clip((z - le) / c, 0, 1)
        th = 0.0045 * np.sqrt(np.clip(t, 0, 1)) * (1 - t) * 2.6 + 0.0012
        camber = 0.012 * np.sin(np.pi * t) + 0.02 * t * t
        return np.maximum(np.maximum(np.abs(y - yy - camber) - th, np.maximum(le - z, z - le - c)), np.maximum(0.13 - x, x - 0.265))
    d = np.minimum(plane(0.79, 0.085), plane(0.725, 0.07))
    e = soft([(-0.69, 0.762), (-0.59, 0.778), (-0.6, 0.712), (-0.672, 0.69)], 0.016)
    end = np.maximum(np.abs(x - 0.265) - 0.0025, poly(e, z, y))
    return np.minimum(d, end)


tank_top = curve((-0.47, 0.965), (-0.42, 1.012), (-0.34, 1.045), (-0.24, 1.055), (-0.14, 1.035), (-0.04, 0.975), (0.04, 0.915))
tank_w = curve((-0.47, 0.11), (-0.4, 0.162), (-0.3, 0.185), (-0.2, 0.178), (-0.1, 0.138), (0.0, 0.102), (0.05, 0.09))


def tank(x, y, z):
    ax = np.abs(x)
    # Shoulder line, with the knees let in below it.
    sh = curve((-0.47, 0.93), (-0.3, 0.975), (-0.15, 0.965), (0.05, 0.89))(z)
    d = y - sh
    w = tank_w(z) - 0.5 * np.maximum(d, 0) - 0.42 * np.maximum(-d, 0) * curve((-0.45, 0.2), (-0.25, 1.0), (0.05, 1.0))(z)
    s = smax(ax - w, y - tank_top(z) + 1.6 * x * x, 0.05)
    # A flat run down the middle for the chin.
    s = smax(s, y - tank_top(z) + 0.006 + np.maximum(ax - 0.06, 0) * 0 - 0.02 * (ax > 0.07), 0.01)
    s = smax(s, 0.85 - 0.12 * np.clip((z + 0.1) / 0.15, -1, 1) * 0.3 - y, 0.02)
    s = smax(s, -0.475 - z, 0.03)
    return smax(s, z - 0.045, 0.02) * 0.85


def airbox(x, y, z):
    s = smax(np.abs(x) - 0.12 - 0.1 * (z + 0.5), y - curve((-0.53, 0.95), (-0.45, 0.985), (-0.4, 1.0))(z) + 2 * x * x, 0.03)
    return np.maximum(np.maximum(s, -0.53 - z), np.maximum(z + 0.4, 0.88 - y)) * 0.85


seat_top = curve((-0.02, 0.895), (0.08, 0.897), (0.2, 0.9), (0.3, 0.915), (0.36, 0.955), (0.4, 0.995))
tail_top = curve((0.02, 0.885), (0.26, 0.9), (0.34, 0.945), (0.4, 0.995), (0.5, 1.033), (0.62, 1.052), (0.74, 1.06), (0.8, 1.058))
tail_bot = curve((0.02, 0.83), (0.2, 0.845), (0.4, 0.9), (0.6, 0.973), (0.8, 1.045))
tail_w = curve((0.02, 0.095), (0.12, 0.128), (0.25, 0.142), (0.4, 0.128), (0.55, 0.1), (0.7, 0.066), (0.8, 0.03))


def seat(x, y, z):
    s = smax(np.abs(x) - tail_w(z) + 0.012, y - seat_top(z) + 1.5 * x * x, 0.035)
    s = smax(s, 0.86 - y, 0.01)
    # Stitched channels across the pad.
    s = s + 0.0016 * np.exp(-(((z - 0.11) % 0.055 - 0.0275) / 0.004) ** 2) * (z < 0.31)
    return np.maximum(np.maximum(s, -0.015 - z), z - 0.372) * 0.85


def tail(x, y, z):
    ax = np.abs(x)
    mid = 0.5 * (tail_top(z) + tail_bot(z))
    d = y - mid
    w = tail_w(z) - 0.35 * np.maximum(d, 0) - 0.75 * np.maximum(-d, 0)
    s = smax(ax - w, y - tail_top(z) + 1.4 * x * x, 0.03)
    s = smax(s, tail_bot(z) - y, 0.012)
    # The pad is let into the front half.
    s = smax(s, -np.maximum(seat(x, y, z) - 0.004, z - 0.375), 0.004)
    # A through-duct on each side, and a flat cut for the light.
    duct = plate([(0.4, 0.955), (0.6, 1.005), (0.62, 1.018), (0.44, 0.985)], 0.03, 0.3, 0.004, 0.01)(ax, y, z)
    s = smax(s, -duct, 0.005)
    s = smax(s, z - 0.775 + 0.8 * (1.045 - y), 0.004)
    return smax(s, 0.03 - z, 0.01) * 0.85


def undertail(x, y, z):
    b = tail_bot(z)
    t = 0.02 - 0.015 * np.clip((z - 0.3) / 0.4, 0, 1)
    s = smax(np.abs(x) - tail_w(z) * 0.72, np.abs(y - b + 0.6 * t) - t, 0.01)
    return np.maximum(np.maximum(s, 0.06 - z), z - 0.7)


def bodywork():
    P = []
    add = lambda mat, f, lo, hi, res, tris, **k: P.append(("body", mat, f, lo, hi, res, tris, k))
    add("paint", nose, (-0.21, 0.67, -0.96), (0.21, 0.98, -0.49), 0.0035, 5200)
    add("lens", lambda x, y, z: np.maximum(nose_solid(x, y, z) + 0.013, np.maximum(eye(0.004)(x, y, z), z + 0.72)), (-0.18, 0.75, -0.95), (0.18, 0.87, -0.7), 0.0035, 700)
    # Under a dark lens, a running-light blade along the brow and two lamps.
    blade = soft([(-0.9, 0.788), (-0.79, 0.817), (-0.75, 0.843), (-0.757, 0.848), (-0.795, 0.824), (-0.905, 0.794)], 0.003)
    lamps = lambda z, y: np.minimum(length(z + 0.862, (y - 0.7915) * 1.35) - 0.011, length(z + 0.822, (y - 0.804) * 1.35) - 0.0115)
    add("headlight", lambda x, y, z: np.maximum(np.maximum(nose_solid(x, y, z) + 0.0105, -nose_solid(x, y, z) - 0.03), np.maximum(np.minimum(poly(blade, z, y), lamps(z, y)), 0.03 - np.abs(x))), (-0.18, 0.76, -0.95), (0.18, 0.87, -0.7), 0.002, 900, far=0.4)
    add("black", lambda x, y, z: np.maximum(length(x / 1.5, y - 0.762) - 0.021, np.maximum(-0.85 - z, z + 0.835)), (-0.04, 0.73, -0.86), (0.04, 0.79, -0.83), 0.004, 60)
    add("glass", screen, (-0.17, 0.85, -0.83), (0.17, 1.11, -0.48), 0.0035, 1100, far=0.3)
    add("paint", mirror(side_panel), (-0.22, 0.4, -0.68), (0.22, 0.88, 0.09), 0.0035, 5200)
    add("paint", lower_panel, (-0.2, 0.1, -0.48), (0.2, 0.56, 0.19), 0.0035, 4400)
    add("black", liner, (-0.2, 0.16, -0.52), (0.2, 0.82, 0.07), 0.006, 500)
    add("carbon", winglet, (-0.29, 0.66, -0.75), (0.29, 0.84, -0.56), 0.0024, 1700, far=0.2)
    add("paint", tank, (-0.2, 0.83, -0.49), (0.2, 1.07, 0.06), 0.004, 2600)
    add("black", airbox, (-0.14, 0.87, -0.54), (0.14, 1.01, -0.39), 0.005, 300)
    add("anod", union(cyl((0, 1.046, -0.24), (0, 1.064, -0.24), 0.034, 0.003), *[cyl((0.024 * np.cos(a), 1.05, -0.24 + 0.024 * np.sin(a)), (0.024 * np.cos(a), 1.067, -0.24 + 0.024 * np.sin(a)), 0.0035) for a in np.arange(6) * np.pi / 3]), (-0.036, 1.04, -0.28), (0.036, 1.07, -0.2), 0.0022, 360, far=0.1)
    add("seat", seat, (-0.14, 0.85, -0.02), (0.14, 1.0, 0.38), 0.004, 1100)
    add("paint", tail, (-0.15, 0.82, 0.02), (0.15, 1.07, 0.8), 0.0035, 4200)
    add("black", undertail, (-0.12, 0.8, 0.05), (0.12, 1.05, 0.72), 0.005, 500)
    light = lambda x, y, z: np.maximum(np.abs(z - 0.7735 + 0.8 * (1.045 - y)) - 0.004, np.maximum(np.abs(y - 1.0415 - 1.2 * x * x) - 0.0052, np.abs(x) - 0.037))
    add("taillight", light, (-0.045, 1.02, 0.72), (0.045, 1.06, 0.8), 0.002, 260, far=0.5)
    # Outer LED blades up the sides of the tail.
    add("taillight", mirror(lambda x, y, z: np.maximum(tail(x, y, z) - 0.002, np.maximum(np.abs(poly([(0.62, 1.035), (0.765, 1.05), (0.765, 1.056), (0.62, 1.043)], z, y)) - 0.0022, 0.02 - x))), (-0.09, 1.01, 0.6), (0.09, 1.07, 0.78), 0.0024, 240, far=0.4)
    return P


# ------------------------------------------------------ frame and motor --


def chassis():
    P = []
    add = lambda mat, f, lo, hi, res, tris, **k: P.append(("body", mat, f, lo, hi, res, tris, k))
    xs = curve((-0.52, 0.045), (-0.42, 0.115), (-0.28, 0.158), (-0.1, 0.158), (0.04, 0.135), (0.12, 0.12))
    spar = [(-0.53, 0.94), (-0.42, 0.915), (-0.2, 0.855), (0.0, 0.775), (0.09, 0.66), (0.115, 0.5), (0.1, 0.37), (0.04, 0.36), (0.03, 0.5), (-0.02, 0.62), (-0.14, 0.7), (-0.3, 0.755), (-0.46, 0.83), (-0.53, 0.86)]
    hole = [(-0.12, 0.79), (-0.02, 0.735), (0.03, 0.66), (0.0, 0.665), (-0.1, 0.735)]
    f = lambda x, y, z: smax(plate(spar, lambda y, z: xs(z) - 0.03, lambda y, z: xs(z) - 0.02 * np.maximum(np.abs(poly(soft(spar), z, y) + 0.03) - 0.02, 0) * 0, 0.007, 0.03)(x, y, z), -plate(hole, lambda y, z: xs(z) - 0.008, 0.3, 0.003, 0.02)(x, y, z), 0.004)
    add("frame", mirror(f), (-0.17, 0.34, -0.55), (0.17, 0.96, 0.13), 0.0045, 2400)
    add("machined", mirror(union(cyl((0.12, 0.47, 0.06), (0.152, 0.47, 0.06), 0.024), cyl((0.12, 0.47, 0.06), (0.158, 0.47, 0.06), 0.014))), (-0.16, 0.44, 0.03), (0.16, 0.5, 0.09), 0.003, 300, far=0.1)
    # Subframe.
    sub = union(capsule((0.09, 0.75, 0.0), (0.075, 0.87, 0.36), 0.012), capsule((0.115, 0.6, 0.08), (0.075, 0.875, 0.38), 0.011))
    add("frame", mirror(sub), (-0.14, 0.57, -0.02), (0.14, 0.9, 0.4), 0.0045, 500)
    # Cases, cylinders and covers.
    case = union(
        box((0, 0.4, -0.12), (0.125, 0.12, 0.2), 0.05),
        box((0, 0.47, 0.02), (0.1, 0.09, 0.1), 0.04),
        box((0, 0.6, -0.27), (0.13, 0.13, 0.085), 0.02, rx=0.35),
        box((0, 0.72, -0.31), (0.12, 0.045, 0.08), 0.02, rx=0.35),
        k=0.03,
    )
    add("engine", case, (-0.14, 0.26, -0.44), (0.14, 0.79, 0.13), 0.006, 1400)
    clutch = union(cyl((0.11, 0.4, 0.0), (0.158, 0.4, 0.0), 0.08, 0.012), cyl((0.1, 0.35, -0.2), (0.135, 0.35, -0.2), 0.062, 0.012), k=0.03)
    ribs = lambda x, y, z: np.maximum(np.abs(((np.arctan2(y - 0.4, z) / np.pi * 6) % 1) - 0.5) * 0.09 - 0.012, np.abs(length(y - 0.4, z) - 0.05) - 0.018)
    add("cover", cut(clutch, lambda x, y, z: np.maximum(ribs(x, y, z), 0.153 - x)), (0.11, 0.28, -0.27), (0.17, 0.49, 0.06), 0.003, 1500)
    gen = union(cyl((-0.1, 0.38, -0.2), (-0.14, 0.38, -0.2), 0.075, 0.014), cyl((-0.11, 0.42, -0.02), (-0.145, 0.42, -0.02), 0.06, 0.014), k=0.03)
    add("cover", gen, (-0.17, 0.29, -0.29), (-0.1, 0.49, 0.05), 0.003, 1000)
    bolts = [cyl((0.14, 0.4 + 0.073 * np.cos(a), 0.073 * np.sin(a)), (0.161, 0.4 + 0.073 * np.cos(a), 0.073 * np.sin(a)), 0.005, 0.001) for a in np.arange(9) * 2 * np.pi / 9]
    add("machined", union(*bolts), (0.14, 0.31, -0.12), (0.175, 0.49, 0.06), 0.0025, 420, far=0.0)
    # Radiator and oil cooler, bowed forward round the front wheel.
    add("fins", lambda x, y, z: box((0, 0.6, -0.47), (0.165, 0.135, 0.018), 0.004, rx=0.18)(x, y, z + 1.0 * x * x), (-0.17, 0.45, -0.53), (0.17, 0.75, -0.41), 0.005, 260)
    add("alloy", mirror(lambda x, y, z: box((0.168, 0.6, -0.47), (0.012, 0.14, 0.022), 0.008, rx=0.18)(x, y, z + 1.0 * x * x)), (-0.19, 0.45, -0.54), (0.19, 0.75, -0.41), 0.004, 300)
    add("fins", lambda x, y, z: box((0, 0.39, -0.445), (0.12, 0.05, 0.015), 0.004, rx=-0.1)(x, y, z + 1.0 * x * x), (-0.13, 0.33, -0.49), (0.13, 0.45, -0.42), 0.005, 160)
    # Rearsets: plate, peg, heel guard, toe lever.
    pl = [(0.1, 0.52), (0.2, 0.5), (0.3, 0.6), (0.33, 0.6), (0.31, 0.5), (0.24, 0.43), (0.17, 0.425), (0.09, 0.45)]
    ph = [(0.225, 0.505), (0.285, 0.555), (0.285, 0.505), (0.24, 0.462)]
    rs = lambda x, y, z: np.maximum(plate(pl, 0.152, 0.16, 0.002, 0.02)(x, y, z), -poly(soft(ph, 0.012), z, y))
    add("frame", mirror(union(rs, capsule((0.13, 0.5, 0.11), (0.156, 0.5, 0.11), 0.012))), (-0.17, 0.41, 0.08), (0.17, 0.61, 0.34), 0.0032, 700, far=0.12)
    peg = lambda x, y, z: cyl((0.16, 0.455, 0.2), (0.25, 0.455, 0.2), 0.011)(x, y, z) + 0.0012 * np.cos(x * 900)
    add("machined", mirror(peg), (-0.255, 0.44, 0.185), (0.255, 0.47, 0.215), 0.0028, 420, far=0.15)
    add("frame", mirror(union(capsule((0.166, 0.45, 0.19), (0.18, 0.44, 0.065), 0.0055), capsule((0.178, 0.44, 0.065), (0.215, 0.44, 0.062), 0.0075))), (-0.225, 0.43, 0.05), (0.225, 0.465, 0.2), 0.0032, 300, far=0.0)
    # Shock.
    a, b = np.array([0, 0.5, 0.215]), np.array([0, 0.82, 0.08])
    add("anod", union(cyl(a, a + (b - a) * 0.5, 0.021), cyl(a + (b - a) * 0.86, b, 0.03)), (-0.035, 0.48, 0.05), (0.035, 0.84, 0.24), 0.004, 260, far=0.0)
    # Exhaust can: a short, sharp-edged silencer on the right.
    axis0, axis1 = np.array([0.168, 0.315, 0.2]), np.array([0.205, 0.475, 0.56])
    ad = (axis1 - axis0) / np.linalg.norm(axis1 - axis0)
    sx = np.array([1, 0, 0]) - ad * ad[0]
    sx /= np.linalg.norm(sx)
    sy = np.cross(ad, sx)
    sy = sy if sy[1] > 0 else -sy

    def can(grow, t0, t1, slant=0.0):
        def f(x, y, z):
            px, py, pz = x - axis0[0], y - axis0[1], z - axis0[2]
            t = px * ad[0] + py * ad[1] + pz * ad[2]
            u = px * sx[0] + py * sx[1] + pz * sx[2]
            v = px * sy[0] + py * sy[1] + pz * sy[2]
            r = curve((-0.02, 0.6), (0.05, 0.95), (0.12, 1.0), (0.3, 0.97), (0.4, 0.86))(t)
            # Rounded pentagon section, flat towards the wheel.
            d = np.full(np.broadcast(u, v).shape, -1.0)
            for k, rad in zip(np.radians([180, 108, 40, -40, -108]), [0.045, 0.062, 0.058, 0.058, 0.062]):
                d = smax(d, u * np.cos(k) + v * np.sin(k) - rad * r, 0.03)
            return np.maximum(d - grow, np.maximum(t0 - t, t + slant * v - t1))
        return f

    add("titan", cut(can(0, 0.0, 0.335), can(-0.006, 0.3, 0.5)), (0.09, 0.22, 0.14), (0.28, 0.56, 0.56), 0.0035, 1300, far=0.25)
    add("carbon", cut(can(0.002, 0.33, 0.385, -0.35), can(-0.012, 0.32, 0.6)), (0.11, 0.38, 0.45), (0.28, 0.57, 0.62), 0.003, 900, far=0.25)
    add("anod", both(can(-0.011, 0.345, 0.352), lambda x, y, z: -capsule(axis1, axis1 + ad * 0.1, 0.024)(x, y, z)), (0.11, 0.38, 0.45), (0.28, 0.57, 0.6), 0.003, 300, far=0.2)
    add("carbon", both(can(0.006, 0.05, 0.3), lambda x, y, z: 0.03 - ((x - axis0[0]) * sx[0] + (y - axis0[1]) * sx[1] + (z - axis0[2]) * sx[2])), (0.15, 0.24, 0.18), (0.29, 0.54, 0.53), 0.0035, 420, far=0.2)
    return P


def pipes():
    """Swept tubes: headers, hoses, spring, chain runs."""
    P = []
    for x in (-0.075, -0.025, 0.025, 0.075):
        p = spline([(x, 0.63, -0.35), (x * 1.05, 0.55, -0.425), (x * 1.1, 0.4, -0.42), (x * 1.1, 0.27, -0.36), (x * 0.8, 0.205, -0.24), (x * 0.4 + 0.03, 0.2, -0.08)], 5)
        P.append(Part("body", "titan", *sweep(p, 0.0185, 10), far=0.3))
    p = spline([(0.03, 0.2, -0.12), (0.05, 0.205, 0.0), (0.12, 0.25, 0.12), (0.168, 0.315, 0.2)], 5)
    P.append(Part("body", "titan", *sweep(p, np.linspace(0.036, 0.034, len(p)), 14), far=0.35))
    a, b = np.array([0, 0.52, 0.207]), np.array([0, 0.795, 0.09])
    t = np.linspace(0, 1, 110)
    k = t * 2 * np.pi * 8
    d = (b - a) / np.linalg.norm(b - a)
    e = np.cross(d, [1, 0, 0])
    P.append(Part("body", "spring", *sweep(a + (b - a) * t[:, None] + 0.034 * (np.cos(k)[:, None] * np.array([1, 0, 0]) + np.sin(k)[:, None] * e), 0.0055, 5), far=0.0))
    # Chain: up over the rear sprocket and round the front one.
    cf, cr = np.array([-0.1, 0.43, 0.0]), np.array([-0.1, REAR[1], REAR[2]])
    pts = []
    for a in np.linspace(np.pi / 2 + 0.05, 3 * np.pi / 2 - 0.05, 9):
        pts.append(cf + 0.036 * np.array([0, np.sin(a), np.cos(a)]))
    for s in np.linspace(0, 1, 14)[1:-1]:
        q = pts[8] * (1 - s) + (cr + np.array([0, -0.11, 0])) * s
        pts.append(q - [0, 0.012 * np.sin(np.pi * s), 0])
    for a in np.linspace(-np.pi / 2, np.pi / 2, 17):
        pts.append(cr + 0.11 * np.array([0, np.sin(a), np.cos(a)]))
    for s in np.linspace(0, 1, 14)[1:]:
        pts.append((cr + np.array([0, 0.11, 0])) * (1 - s) + pts[0] * s)
    v, f = sweep(pts, 1.0, 4, caps=False)
    c = np.repeat(np.array(pts), 4, 0)
    o = v - c
    rad = np.linalg.norm(o[:, 1:], axis=1, keepdims=True)
    v = c + np.c_[np.sign(np.round(o[:, :1], 3)) * 0.0085, np.where(rad > 0.3, o[:, 1:] / np.maximum(rad, 1e-9) * 0.0085, 0)]
    P.append(Part("arm", "chain", v, f, far=0.5))
    # Brake lines and a loom.
    for s in (-1, 1):
        q = spline([(0.03 * s, 0.93, -0.55), (0.075 * s, 0.86, -0.61), (0.125 * s, 0.7, -0.62), (0.13 * s, 0.55, -0.6)], 6)
        P.append(Part("steer", "rubber", *sweep(q, 0.0042, 5), far=0.0))
    return P


def front_end():
    P = []
    add = lambda g, mat, f, lo, hi, res, tris, **k: P.append((g, mat, f, lo, hi, res, tris, k))
    at = lambda s, x=0.0, o=0.0: FRONT + RAKE * s + np.array([x, 0, 0]) + o * np.array([0, -RAKE[2], RAKE[1]])
    # Outer tubes, clamps, caps.
    leg = union(cyl(at(0.33, 0.105), at(0.52, 0.105), 0.029, 0.003), cyl(at(0.5, 0.105), at(0.735, 0.105), 0.0265, 0.003))
    add("steer", "gold", mirror(leg), (-0.14, 0.6, -0.65), (0.14, 1.05, -0.45), 0.0035, 700, far=0.25)
    add("steer", "machined", mirror(union(cyl(at(0.735, 0.105), at(0.747, 0.105), 0.024), cyl(at(0.74, 0.105), at(0.756, 0.105), 0.011))), (-0.14, 0.97, -0.5), (0.14, 1.03, -0.45), 0.003, 260, far=0.0)

    def yoke(s, h, w):
        def f(x, y, z):
            t = (y - FRONT[1]) * RAKE[1] + (z - FRONT[2]) * RAKE[2] - s
            o = -(y - FRONT[1]) * RAKE[2] + (z - FRONT[2]) * RAKE[1]
            ax = np.abs(x)
            d = smin(length(ax - 0.105, o) - 0.038, np.maximum(ax - 0.105, np.abs(o - 0.028 * (1 - (ax / 0.105) ** 2)) - w), 0.03)
            pocket = np.maximum(length(ax - 0.05, o - 0.022) - 0.014, h * 0.2 - t)
            return smax(smax(d, np.abs(t) - h, 0.004), -pocket, 0.003)
        return f

    add("steer", "alloy", yoke(0.705, 0.011, 0.024), (-0.15, 0.93, -0.56), (0.15, 1.02, -0.4), 0.0032, 900, far=0.12)
    add("steer", "anod", yoke(0.55, 0.017, 0.03), (-0.15, 0.78, -0.6), (0.15, 0.9, -0.44), 0.004, 500, far=0.12)
    # Clip-ons, grips, levers, switchgear, master cylinder.
    g0, g1 = np.array([0.33, 0.94, -0.42]), np.array([0.425, 0.934, -0.402])
    bar = union(capsule((0.12, 0.952, -0.468), g0, 0.0115), cyl(at(0.655, 0.105), at(0.69, 0.105), 0.036, 0.003), k=0.01)
    add("steer", "anod", mirror(bar), (-0.35, 0.9, -0.56), (0.35, 1.0, -0.4), 0.0035, 900, far=0.15)
    d = (g1 - g0) / np.linalg.norm(g1 - g0)
    grip = lambda x, y, z: cyl(g0, g1, 0.0165, 0.003)(x, y, z) + 0.0008 * np.cos((x - g0[0]) * 1100)
    add("steer", "rubber", mirror(union(grip, cyl(g0 - d * 0.004, g0 + d * 0.004, 0.023))), (-0.44, 0.91, -0.45), (0.44, 0.97, -0.38), 0.003, 600, far=0.2)
    add("steer", "machined", mirror(cyl(g1, g1 + d * 0.022, 0.0155, 0.004)), (-0.46, 0.91, -0.43), (0.46, 0.96, -0.37), 0.003, 160, far=0.0)
    add("steer", "black", mirror(union(box((0.302, 0.945, -0.425), (0.018, 0.017, 0.02), 0.007), box((0.3, 0.968, -0.42), (0.008, 0.005, 0.008), 0.003))), (-0.33, 0.92, -0.46), (0.33, 0.98, -0.39), 0.003, 260, far=0.0)
    lev = tube(spline([(0.27, 0.947, -0.45), (0.3, 0.945, -0.478), (0.35, 0.94, -0.487), (0.41, 0.935, -0.47), (0.438, 0.934, -0.468)], 4), np.linspace(0.0075, 0.0055, 17))
    add("steer", "alloy", mirror(lev), (-0.45, 0.92, -0.5), (0.45, 0.96, -0.43), 0.003, 420, far=0.1)
    # Bar-end lever guards, as race bikes wear.
    add("steer", "carbon", mirror(union(capsule((0.442, 0.934, -0.4), (0.458, 0.936, -0.47), 0.007), capsule((0.458, 0.936, -0.47), (0.44, 0.936, -0.515), 0.0065), k=0.01)), (-0.47, 0.92, -0.53), (0.47, 0.95, -0.38), 0.003, 260, far=0.15)
    add("steer", "black", union(cyl((0.225, 0.965, -0.47), (0.225, 1.0, -0.462), 0.019, 0.003), box((0.235, 0.95, -0.462), (0.035, 0.01, 0.012), 0.005)), (0.19, 0.93, -0.5), (0.28, 1.01, -0.43), 0.003, 260, far=0.0)
    # Dash.
    add("body", "black", box((0, 0.995, -0.585), (0.072, 0.043, 0.01), 0.008, rx=-0.75), (-0.08, 0.95, -0.63), (0.08, 1.04, -0.54), 0.004, 160)
    add("body", "lcd", box((0, 1.001, -0.578), (0.064, 0.036, 0.004), 0.003, rx=-0.75), (-0.07, 0.96, -0.62), (0.07, 1.04, -0.54), 0.004, 60)
    # Lower legs: stanchion, foot, caliper, axle.
    add("lower", "machined", mirror(union(cyl(at(0.02, 0.105), at(0.4, 0.105), 0.0215, 0.002))), (-0.13, 0.33, -0.75), (0.13, 0.73, -0.55), 0.0035, 340, far=0.3)
    foot = union(cyl(at(-0.03, 0.105), at(0.085, 0.105), 0.027, 0.004), cyl(FRONT + [0.075, 0, 0], FRONT + [0.132, 0, 0], 0.027, 0.004), k=0.012)

    def polar(x, y, z):
        return length(y - FRONT[1], z - FRONT[2]), np.arctan2(y - FRONT[1], z - FRONT[2])

    def lug(x, y, z):
        r, a = polar(x, y, z)
        return np.maximum(np.maximum(np.abs(x - 0.108) - 0.009, np.abs(r - 0.1) - 0.05), np.abs(a - np.radians(50)) * r - 0.045)

    add("lower", "anod", mirror(union(foot, lug, k=0.012)), (-0.14, 0.27, -0.76), (0.14, 0.48, -0.6), 0.0035, 800, far=0.15)

    def caliper(x, y, z):
        r, a = polar(x, y, z)
        a = a - np.radians(27)
        s = a * r
        d = smax(np.abs(x - 0.088) - 0.036, np.abs(s) - 0.066, 0.008)
        d = smax(d, r - 0.176 + 2.2 * s * s, 0.01)
        d = smax(d, 0.108 - r, 0.01)
        d = smax(d, -np.maximum(np.abs(x - 0.088) - 0.0065, r - 0.163), 0.002)
        for q in (-0.032, 0.032):
            d = smin(d, np.maximum(length(r - 0.136, s - q) - 0.0195, np.abs(x - 0.088) - 0.042), 0.004)
        return smax(d, -np.maximum(np.maximum(np.abs(s) - 0.007, 0.15 - r), 0.012 - np.abs(x - 0.088) * 0), 0.003)

    add("lower", "caliper", mirror(caliper), (-0.135, 0.3, -0.66), (0.135, 0.52, -0.53), 0.0028, 1500, far=0.18)
    add("lower", "machined", mirror(cyl(FRONT + [0.1, 0, 0], FRONT + [0.139, 0, 0], 0.014, 0.003)), (-0.142, 0.3, -0.74), (0.142, 0.35, -0.7), 0.003, 200, far=0.0)

    def fender(x, y, z):
        r, a = polar(x, y, z)
        ax = np.abs(x)
        deg = np.degrees(a)
        o = smax(ax - 0.077, r - (R_WHEEL + 0.022) + 3.5 * x * x + 0.0, 0.035)
        d = np.maximum(o, -(o + 0.0045))
        # Beaked at the front, sides swept down to the fork.
        side = 0.245 + 0.05 * np.clip(np.abs(deg - 68) / 60, 0, 1) ** 1.5
        d = np.maximum(d, side - r)
        d = np.maximum(d, (deg - 128 + 500 * ax * ax * 9 / 10 * 1.0) * 0.005)
        return np.maximum(d, (20 + 250 * ax - deg) * 0.005) * 0.85

    add("lower", "paint", fender, (-0.08, 0.4, -0.99), (0.08, 0.69, -0.36), 0.0032, 2000, far=0.16)
    return P


def rear_end():
    P = []
    add = lambda mat, f, lo, hi, res, tris, **k: P.append(("arm", mat, f, lo, hi, res, tris, k))
    left = [(0.02, 0.51), (0.12, 0.535), (0.3, 0.52), (0.46, 0.475), (0.62, 0.4), (0.73, 0.36), (0.765, 0.35), (0.765, 0.3), (0.6, 0.3), (0.42, 0.345), (0.24, 0.4), (0.1, 0.425), (0.02, 0.435)]
    win = [(0.33, 0.475), (0.45, 0.44), (0.55, 0.39), (0.48, 0.375), (0.36, 0.41), (0.28, 0.445)]
    win2 = [(0.16, 0.5), (0.27, 0.488), (0.225, 0.45), (0.15, 0.462)]
    right = [(0.02, 0.51), (0.12, 0.54), (0.28, 0.55), (0.44, 0.52), (0.6, 0.43), (0.73, 0.36), (0.765, 0.35), (0.765, 0.3), (0.66, 0.31), (0.5, 0.41), (0.36, 0.455), (0.2, 0.455), (0.08, 0.425), (0.02, 0.435)]
    wr = [(0.3, 0.518), (0.42, 0.495), (0.54, 0.43), (0.48, 0.445), (0.36, 0.482)]
    xl = curve((0.0, 0.125), (0.2, 0.142), (0.5, 0.142), (0.77, 0.134))

    def arm(x, y, z):
        def one(o, ws, s):
            d = plate(o, lambda y, z: xl(z) - 0.03, lambda y, z: xl(z), 0.008, 0.03)(x * s, y, z)
            for w in ws:
                d = smax(d, -np.maximum(poly(soft(w, 0.018), z, y), xl(z) - 0.022 - x * s), 0.004)
            return d
        d = np.minimum(one(left, [win, win2], -1), one(right, [wr], 1))
        brace = box((0, 0.475, 0.2), (0.12, 0.045, 0.045), 0.02)(x, y, z)
        tube_ = cyl((-0.12, 0.47, 0.06), (0.12, 0.47, 0.06), 0.04, 0.004)(x, y, z)
        return smin(d, np.minimum(brace, tube_), 0.02)

    add("alloy", arm, (-0.15, 0.28, 0.0), (0.15, 0.57, 0.78), 0.004, 3200, far=0.18)
    adj = lambda x, y, z: np.minimum(box((0.13, REAR[1], REAR[2]), (0.0155, 0.022, 0.034), 0.004)(x, y, z), cyl((0.12, REAR[1], REAR[2]), (0.153, REAR[1], REAR[2]), 0.0155, 0.002)(x, y, z))
    add("anod", mirror(adj), (-0.157, 0.29, 0.65), (0.157, 0.36, 0.75), 0.003, 420, far=0.0)

    def hugger(x, y, z):
        r, a = length(y - REAR[1], z - REAR[2]), np.degrees(np.arctan2(y - REAR[1], z - REAR[2]))
        ax = np.abs(x)
        o = smax(ax - 0.112, r - (R_WHEEL + 0.022) + 2.2 * x * x, 0.04)
        d = np.maximum(np.maximum(o, -(o + 0.0045)), 0.262 + 0.05 * np.clip((120 - a) / 40, 0, 1) - r)
        return np.maximum(np.maximum(d, (86 + 160 * ax - a) * 0.0055), (a - 172 + 100 * ax) * 0.0055) * 0.85

    add("carbon", hugger, (-0.115, 0.33, 0.34), (0.115, 0.69, 0.72), 0.0036, 1500, far=0.18)
    guard = [(0.1, 0.51), (0.4, 0.49), (0.6, 0.462), (0.6, 0.445), (0.36, 0.465), (0.1, 0.485)]
    add("carbon", lambda x, y, z: np.minimum(plate(guard, 0.085, 0.0885, 0.001, 0.008)(-x, y, z), plate([(0.1, 0.512), (0.4, 0.492), (0.6, 0.464), (0.6, 0.46), (0.4, 0.487), (0.1, 0.507)], 0.085, 0.118, 0.001, 0)(-x, y, z)), (-0.12, 0.44, 0.09), (-0.08, 0.52, 0.61), 0.0025, 320, far=0.0)
    # Rear caliper, slung under the arm on the right.
    def cal(x, y, z):
        r, a = length(y - REAR[1], z - REAR[2]), np.arctan2(y - REAR[1], z - REAR[2]) - np.radians(128)
        s = a * r
        d = smax(smax(np.abs(x - 0.1) - 0.026, np.abs(s) - 0.04, 0.008), np.abs(r - 0.1) - 0.028, 0.01)
        return smax(d, -np.maximum(np.abs(x - 0.1) - 0.005, r - 0.115), 0.002)
    add("caliper", cal, (0.07, 0.36, 0.58), (0.13, 0.45, 0.7), 0.003, 420, far=0.1)
    return P


def rim(front):
    c = FRONT if front else REAR
    half = 0.053 if front else 0.082
    g = "front" if front else "rear"
    P = []

    def f(x, y, z):
        y, z = y - c[1], z - c[2]
        r, a = length(y, z), np.arctan2(y, z)
        ax = np.abs(x)
        # Barrel with a drop centre and rolled lips.
        rr = R_RIM - 0.006 - 0.014 * np.clip(1 - (ax / (half * 0.72)) ** 4, 0, 1)
        d = np.maximum(np.abs(r - rr) - 0.0035, ax - half)
        d = np.minimum(d, length(ax - half + 0.003, r - R_RIM + 0.002) - 0.0058)
        # Five spokes that split into a Y on the way out.
        k = 2 * np.pi / 5
        b = np.abs(((a + k / 2) % k) - k / 2)
        split = np.clip((r - 0.075) / 0.13, 0, 1)
        off = 0.185 * split ** 1.15
        w = 0.0125 - 0.0035 * split
        s = r * np.sin(np.abs(b - off))
        t = 0.017 - 0.007 * np.clip((r - 0.05) / 0.15, 0, 1)
        sp = smax(s - w, ax * (1 if front else 1) - t, 0.008)
        sp = np.maximum(sp, r - R_RIM + 0.012)
        d = smin(d, sp, 0.014)
        hub = smax(r - 0.036, ax - (0.07 if front else 0.08), 0.006)
        return smax(smin(d, hub, 0.016), 0.012 - r, 0.002)

    lo, hi = (-0.09, c[1] - R_RIM - 0.01, c[2] - R_RIM - 0.01), (0.09, c[1] + R_RIM + 0.01, c[2] + R_RIM + 0.01)
    P.append((g, "rim", f, lo, hi, 0.0032, 5200, dict(far=0.16)))
    arms = 6

    def carrier(x, y, z):
        r, a = length(y - c[1], z - c[2]), np.arctan2(y - c[1], z - c[2])
        ro, ri = (0.124, 0.044) if front else (0.079, 0.036)
        b = np.abs(((a / (2 * np.pi) * arms) % 1) - 0.5) * 2 * np.pi / arms
        d = smin(np.abs(r - ri - 0.004) - 0.008, np.maximum(r * np.sin(np.clip(b, 0, 1.5)) - 0.009, np.maximum(ri - r, r - ro)), 0.012)
        x0 = 0.083 if front else 0.098
        return smax(d, np.abs((np.abs(x) if front else x) - x0) - 0.004, 0.002)

    lim = 0.13 if front else 0.085
    P.append((g, "gold" if front else "anod", carrier, (-0.09 if front else 0.09, c[1] - lim, c[2] - lim), (0.09 if front else 0.105, c[1] + lim, c[2] + lim), 0.0028, 1500 if front else 500, dict(far=0.12)))
    if not front:
        def sprocket(x, y, z):
            r, a = length(y - c[1], z - c[2]), np.arctan2(y - c[1], z - c[2])
            d = r - 0.108 - 0.0035 * np.cos(a * 42)
            b = np.abs(((a / (2 * np.pi) * 5) % 1) - 0.5) * 2 * np.pi / 5
            hole = length(r * np.cos(b) - 0.07, r * np.sin(b)) - 0.021
            return smax(smax(d, -hole, 0.003), np.maximum(np.abs(x + 0.1) - 0.0035, 0.03 - r), 0.001)
        P.append((g, "machined", sprocket, (-0.105, c[1] - 0.115, c[2] - 0.115), (-0.095, c[1] + 0.115, c[2] + 0.115), 0.0022, 1100, dict(far=0.12)))
    return P


def wheels():
    P = []
    for g, c, w in (("front", FRONT, 0.061), ("rear", REAR, 0.096)):
        # Tyre: a round crown, a shoulder, a sidewall tucking into the rim.
        ph = np.linspace(-1, 1, 19)
        prof = []
        for t in ph:
            a = t * np.pi / 2
            x = w * np.sin(a) if abs(t) < 0.999 else w * np.sign(t)
            prof.append((x, R_WHEEL - (R_WHEEL - 0.262) * (1 - np.cos(a) ** 0.72 if abs(t) < 0.999 else 1)))
        e = w * 0.86
        prof = [(-e, R_RIM + 0.001), (-w * 0.965, 0.236)] + prof + [(w * 0.965, 0.236), (e, R_RIM + 0.001)]
        P.append(Part(g, "tyre", *lathe(prof, c, 72), far=0.3, crease=80))
        for x, ro, ri in ([(-0.088, 0.162, 0.12), (0.088, 0.162, 0.12)] if g == "front" else [(0.1, 0.112, 0.075)]):
            q = [(x + 0.0026, ri), (x + 0.0026, ro), (x - 0.0026, ro), (x - 0.0026, ri), (x + 0.0026, ri)]
            P.append(Part(g, "disc", *lathe(q[::-1], c, 56), far=0.4))
    return P


# ----------------------------------------------------------- the helmet --


def helmet():
    P = []
    add = lambda mat, f, lo, hi, res, tris, **k: P.append(("helmet", mat, f, lo, hi, res, tris, k))

    def shell_(x, y, z):
        skull = ell((0, 0.012, 0.004), (0.125, 0.132, 0.15))(x, y, z)
        back = ell((0, -0.02, 0.045), (0.112, 0.105, 0.115))(x, y, z)
        # Chin bar: juts forward, drawn to a blunt point.
        chin = ell((0, -0.062, -0.052), (0.106, 0.068, 0.122))(x, y, z)
        d = smin(smin(skull, back, 0.05), chin, 0.045)
        # Crisp line where the jaw turns under.
        d = smax(d, (-0.116 - 0.05 * (z + 0.05)) - y, 0.014)
        return d

    port = soft([(-0.2, 0.052), (-0.03, 0.06), (0.012, 0.03), (0.004, -0.018), (-0.04, -0.04), (-0.2, -0.046)], 0.03)
    hole = lambda x, y, z: poly(port, z, y + 0.03 * np.clip(z + 0.02, -1, 0) * 0)

    def shell_cut(x, y, z):
        o = shell_(x, y, z)
        d = smax(o, -(o + 0.012), 0.002)
        d = smax(d, -hole(x, y, z), 0.004)
        d = smax(d, -np.maximum(length(x, (z - 0.01) * 0.9) - 0.095, y + 0.095), 0.006)
        # Moulded lines: a channel over the crown and a swage behind the visor.
        ax = np.abs(x)
        ch = np.abs(ax - 0.045 - 0.05 * np.clip(0.1 - y, 0, 0.2)) - 0.003
        d = smax(d, -np.maximum(np.maximum(ch, o * -1 - 0.0035), 0.075 - y), 0.003)
        # Chin vent and brow vents.
        d = smax(d, -np.maximum(np.maximum(poly(soft([(-0.2, -0.066), (-0.1, -0.066), (-0.1, -0.084), (-0.2, -0.08)], 0.004), z, y), ax - 0.036), -(o + 0.009)), 0.003)
        for q in (0.022, 0.05):
            d = smax(d, -np.maximum(np.maximum(np.abs(ax - q) - 0.007, np.abs(z + 0.078 - 0.3 * (ax - 0.02)) - 0.014), 0.07 - y), 0.002)
        return d

    add("helmet", shell_cut, (-0.135, -0.13, -0.18), (0.135, 0.15, 0.17), 0.003, 5600, far=0.2)
    add("visor", lambda x, y, z: np.maximum(np.maximum(shell_(x, y, z) - 0.0025, -shell_(x, y, z) - 0.0012), hole(x, y, z) - 0.009), (-0.135, -0.06, -0.18), (0.135, 0.07, 0.03), 0.0026, 1500, far=0.25, crease=60)
    add("black", lambda x, y, z: np.maximum(np.abs(shell_(x, y, z) + 0.001) - 0.003, np.abs(hole(x, y, z) - 0.0105) - 0.0022), (-0.135, -0.065, -0.18), (0.135, 0.075, 0.035), 0.0024, 1100, far=0.1)
    add("anod", mirror(cyl((0.115, 0.006, -0.022), (0.13, 0.006, -0.022), 0.0155, 0.004)), (-0.133, -0.012, -0.04), (0.133, 0.024, 0.0), 0.0025, 260, far=0.0)

    def spoiler(x, y, z):
        ax = np.abs(x)
        yy = 0.112 - 0.2 * (z - 0.07) - 0.9 * ax * ax * 4 * 0.6
        th = 0.009 * np.clip((0.2 - z) / 0.12, 0.15, 1)
        d = smax(np.abs(y - yy) - th, ax - 0.072 + 0.22 * np.clip(z - 0.1, 0, 1), 0.008)
        d = np.maximum(np.maximum(d, 0.02 - z), z - 0.192 + 2.5 * ax * ax)
        fin = np.maximum(np.abs(ax - 0.026) - 0.004, np.maximum(np.maximum(y - yy - 0.004, yy - 0.04 - y), np.maximum(0.06 - z, z - 0.165)))
        return np.minimum(d, fin)

    add("carbon", spoiler, (-0.08, 0.02, 0.01), (0.08, 0.135, 0.195), 0.0026, 1000, far=0.2)
    add("black", union(lambda x, y, z: np.maximum(np.maximum(shell_(x, y, z) + 0.0075, -shell_(x, y, z) - 0.03), np.maximum(-y - 0.088, z + 0.11)), lambda x, y, z: np.maximum(np.maximum(shell_(x, y, z) + 0.007, -shell_(x, y, z) - 0.012), np.maximum(0.072 - y, z + 0.05))), (-0.05, -0.1, -0.18), (0.05, 0.13, -0.05), 0.004, 200, far=0.0)
    # Chin curtain, neck roll and the neck itself.
    roll = lambda x, y, z: length(length(x, (z - 0.012) * 0.86) - 0.08, (y + 0.113 + 0.05 * (z + 0.05)) * 0.8) - 0.014
    add("cloth", roll, (-0.1, -0.15, -0.12), (0.1, -0.08, 0.13), 0.004, 600, far=0.2)
    add("cloth", capsule((0, -0.06, 0.02), (0, -0.17, 0.075), 0.055, 0.052), (-0.075, -0.24, -0.06), (0.075, 0.0, 0.17), 0.006, 300, far=0.3)
    return P


# --------------------------------------------------------- put together --


def run(job):
    g, mat, f, lo, hi, res, tris, k = JOBS[job]
    # Budgets are written generously; the whole set is thinned together.
    return Part(g, mat, *solid(f, lo, hi, res, max(int(tris * 0.72), 24)), **k)


JOBS = bodywork() + chassis() + front_end() + rear_end() + rim(True) + rim(False) + helmet()


def corners(v, t, crease):
    """Splits vertices along creases: returns positions, normals, faces."""
    fn = np.cross(v[t[:, 1]] - v[t[:, 0]], v[t[:, 2]] - v[t[:, 0]])
    area = np.linalg.norm(fn, axis=1, keepdims=True)
    keep = area[:, 0] > 1e-12
    t, fn, area = t[keep], fn[keep], area[keep]
    un = fn / area
    nf = len(t)
    c = t.ravel()
    fi = np.repeat(np.arange(nf), 3)
    # Angle weights keep big faces from dominating.
    ang = np.empty((nf, 3))
    for i in range(3):
        a, b = v[t[:, (i + 1) % 3]] - v[t[:, i]], v[t[:, (i + 2) % 3]] - v[t[:, i]]
        ang[:, i] = np.arccos(np.clip((a * b).sum(1) / np.maximum(np.linalg.norm(a, axis=1) * np.linalg.norm(b, axis=1), 1e-12), -1, 1))
    ang = ang.ravel()
    order = np.argsort(c, kind="stable")
    start = np.searchsorted(c[order], np.arange(len(v) + 1))
    lim = np.cos(np.radians(crease))
    pos, nrm, face = [], [], np.empty(nf * 3, int)
    for q in range(len(v)):
        ks = order[start[q] : start[q + 1]]
        if not len(ks):
            continue
        n = un[fi[ks]]
        dots = n @ n.T > lim
        m = (dots[:, :, None] * (n * ang[ks][:, None])[None]).sum(1)
        m /= np.maximum(np.linalg.norm(m, axis=1, keepdims=True), 1e-12)
        got = []
        for k, mm in zip(ks, m):
            for j, e in got:
                if e @ mm > 0.996:
                    face[k] = j
                    break
            else:
                got.append((len(pos), mm))
                face[k] = len(pos)
                pos.append(v[q])
                nrm.append(mm)
    return np.array(pos), np.array(nrm), face.reshape(-1, 3)


def occlusion(parts):
    """Darkens crevices: rays through a coarse voxel copy of the bike."""
    res = 0.011
    lo, hi = np.array([-0.5, 0.0, -1.1]), np.array([0.5, 1.2, 1.1])
    n = np.ceil((hi - lo) / res).astype(int)
    rng = np.random.default_rng(7)
    grids = {}
    for name in ("bike", "helmet"):
        occ = np.zeros(n, np.float32)
        for p in parts:
            if (p.group == "helmet") != (name == "helmet") or p.mat == "glass":
                continue
            v = p.v + ([0, 0.6, 0] if name == "helmet" else 0)
            a, b, c = (v[p.f[:, i]] for i in range(3))
            area = np.linalg.norm(np.cross(b - a, c - a), axis=1) / 2
            m = np.maximum(np.ceil(area / (res * res) * 3), 1).astype(int)
            i = np.repeat(np.arange(len(m)), m)
            u, w = rng.random(len(i)), rng.random(len(i))
            s = u + w > 1
            u[s], w[s] = 1 - u[s], 1 - w[s]
            q = a[i] + (b - a)[i] * u[:, None] + (c - a)[i] * w[:, None]
            k = np.clip(((q - lo) / res).astype(int), 0, n - 1)
            occ[tuple(k.T)] = 1
        grids[name] = occ
    k = np.arange(48) + 0.5
    ph, th = np.arccos(1 - 2 * k / 48), np.pi * (1 + 5**0.5) * k
    dirs = np.stack([np.cos(th) * np.sin(ph), np.cos(ph), np.sin(th) * np.sin(ph)], 1)
    for p in parts:
        v = p.pos + ([0, 0.6, 0] if p.group == "helmet" else 0)
        occ = grids["helmet" if p.group == "helmet" else "bike"]
        tot, w = np.zeros(len(v)), np.zeros(len(v))
        for d in dirs:
            c = p.nrm @ d
            on = c > 0.08
            hit = np.zeros(on.sum())
            for s in (0.022, 0.033, 0.047, 0.066, 0.092, 0.13, 0.18):
                q = (v[on] + p.nrm[on] * 0.012 + d * s - lo) / res - 0.5
                hit = np.maximum(hit, map_coordinates(occ, q.T, order=1, mode="constant") * (1 - s / 0.26))
            tot[on] += c[on] * (1 - np.clip(hit * 1.3, 0, 1))
            w[on] += c[on]
        p.ao = np.clip(tot / np.maximum(w, 1e-6), 0, 1) ** 1.15


def far_of(p):
    import fast_simplification

    if p.far <= 0:
        return None
    want = max(int(len(p.f) * p.far * 0.6), 24)
    v, t = fast_simplification.simplify(p.v.astype(np.float32), p.f.astype(np.int32), target_count=want, agg=6)
    if len(t) < 4:
        return None
    return Part(p.group, p.mat, np.asarray(v, float), np.asarray(t, int), crease=55)


GROUPS = ["body", "steer", "lower", "arm", "front", "rear", "helmet"]


def pack(levels):
    blob = bytearray()
    head = {"groups": {}}

    def put(a):
        while len(blob) % 4:
            blob.append(0)
        o = len(blob)
        blob.extend(a.tobytes())
        return o

    for g in GROUPS + ["glass"]:
        head["groups"][g] = []
        for parts in levels:
            ps = [p for p in parts if (p.mat == "glass") == (g == "glass") and (g == "glass" or p.group == g)]
            pos = np.concatenate([p.pos for p in ps])
            nrm = np.concatenate([p.nrm for p in ps])
            col, prm, idx, n = [], [], [], 0
            for p in ps:
                c, rough, metal, coat, kind = MAT[p.mat]
                m = len(p.pos)
                col.append(np.tile(np.r_[np.sqrt(c), coat], (m, 1)))
                prm.append(np.c_[np.full(m, rough), np.full(m, metal), p.ao, np.full(m, kind / 255)])
                idx.append(p.idx + n)
                n += m
            assert n < 65536, (g, n)
            idx = np.concatenate(idx)
            head["groups"][g].append(
                dict(
                    verts=n,
                    tris=len(idx),
                    pos=put(np.clip(np.round(pos * 16000), -32767, 32767).astype("<i2")),
                    nrm=put(np.round(nrm * 127).astype("i1")),
                    col=put(np.round(np.clip(np.concatenate(col), 0, 1) * 255).astype("u1")),
                    prm=put(np.round(np.clip(np.concatenate(prm), 0, 1) * 255).astype("u1")),
                    idx=put(idx.astype("<u2")),
                )
            )
    h = json.dumps(head, separators=(",", ":")).encode()
    h += b" " * (-(4 + len(h)) % 4)
    open(f"{sys.argv[1]}/bike.bin", "wb").write(struct.pack("<I", len(h)) + h + bytes(blob))
    for g, l in head["groups"].items():
        print(f"{g:8}", [x["tris"] for x in l])
    print("total", [sum(l[i]["tris"] for l in head["groups"].values()) for i in range(2)], "bytes", len(blob))


if __name__ == "__main__":
    with ProcessPoolExecutor(4) as ex:
        near = list(ex.map(run, range(len(JOBS)))) + pipes() + wheels()
    far = [q for q in map(far_of, near) if q]
    for level in (near, far):
        for p in level:
            p.pos, p.nrm, p.idx = corners(p.v, p.f, p.crease)
        occlusion(level)
    pack([near, far])

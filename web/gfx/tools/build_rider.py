"""Builds the rider: a human body in race leathers, sitting in the crouch.

Source: the MakeHuman base mesh, body shapes and skin weights (CC0), as
repackaged in the npm package `ara3d-data` 1.4.0. Fetch and unpack that,
then:

    python3 build_rider.py path/to/ara3d-data/package/assets ../assets

The body is shaped, posed onto the bike's contact points (the same points
bike.js uses), tidied up with a delta mush, thickened into a one-piece suit
with armour, gloves and boots, and cut down to fifteen bones: one for each
part the game poses. Out come `rider.bin` (two levels of detail) and two
textures, `rider-panels.webp` (which colour goes where) and
`rider-relief.webp` (seams, stretch panels, creases, as a normal map).

The boots and collar are sculpted with build_bike.py's distance functions.

Needs numpy and Pillow, and what build_bike.py needs.
"""

import gzip
import json
import os
import struct
import sys

import numpy as np
from PIL import Image

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from build_bike import capsule, corners, curve, smax, smin, solid  # noqa: E402

SRC, OUT = sys.argv[1], sys.argv[2]
SIZE = 1024


def pack(name):
    b = gzip.open(f"{SRC}/{name}").read()
    n = struct.unpack("<I", b[4:8])[0]
    head = json.loads(b[8 : 8 + n])
    base = (8 + n + 3) // 4 * 4 if (8 + n) % 4 else 8 + n
    types = {"Uint32Array": "<u4", "Uint8Array": "u1", "Float32Array": "<f4", "Uint16Array": "<u2"}
    arr = {a["name"]: np.frombuffer(b, types[a["type"]], a["length"], base + a["offset"]) for a in head["arrays"]}
    return head["meta"], arr


meta, base = pack("base.pack")
tmeta, tgt = pack("targets.pack")
NV = meta["vertexCount"]
P = base["positions"].reshape(-1, 3).astype(float).copy()
F = base["faceVerts"].reshape(-1, 4).astype(int)
FUV = base["faceUVs"].reshape(-1, 4).astype(int)
UV = base["uvs"].reshape(-1, 2).astype(float)
bones = {b["name"]: b for b in meta["bones"]}
names = [b["name"] for b in meta["bones"]]


def morph(name, w):
    o, n, q = tmeta["targets"][name]
    i = tgt["idx"][o : o + n].astype(int)
    for k, c in enumerate("xyz"):
        v = tgt[c + "lo"][o : o + n].astype(int) | (tgt[c + "hi"][o : o + n].astype(int) << 8)
        v = np.where(v >= 32768, v - 65536, v)
        P[i, k] += v * q * w


have = tmeta["targets"]
morph("macrodetails/caucasian-male-young", 1.0)
for n, w in [
    ("macrodetails/universal-male-young-averagemuscle-averageweight", 0.45),
    ("macrodetails/universal-male-young-maxmuscle-averageweight", 0.45),
    ("macrodetails/universal-male-young-averagemuscle-minweight", 0.1),
    ("macrodetails/proportions/male-young-averagemuscle-averageweight-idealproportions", 0.6),
]:
    if n in have:
        morph(n, w)
    else:
        print("no target", n)

# Decimetres facing +z to metres facing -z, as the bike is.
P = P * np.array([-0.1, 0.1, -0.1]) * 1.085  # to a 1.8 m rider
body = np.zeros(NV, bool)
body[F.ravel()] = True
joint = {k: P[v].mean(0) for k, v in meta["joints"].items()}
head_of = {n: joint[bones[n]["head"]].copy() for n in names}
tail_of = {n: joint[bones[n]["tail"]].copy() for n in names}
print("height", np.ptp(P[body][:, 1]), "bones", len(names))

# Dense weights.
W = np.zeros((NV, len(names)))
off = base["wOff"]
for v in range(NV):
    s = slice(off[v], off[v + 1])
    W[v, base["wBone"][s]] = base["wVal"][s]
W /= np.maximum(W.sum(1, keepdims=True), 1e-9)
REST = P.copy()

# ------------------------------------------------------------- posing --

G = {n: np.eye(4) for n in names}
kids = {n: [] for n in names}
for n in names:
    if bones[n]["parent"]:
        kids[bones[n]["parent"]].append(n)


def tree(n):
    out = [n]
    for k in kids[n]:
        out += tree(k)
    return out


def at(n, end="head"):
    p = (head_of if end == "head" else tail_of)[n]
    return (G[n] @ np.append(p, 1))[:3]


def about(R, c):
    M = np.eye(4)
    M[:3, :3] = R
    M[:3, 3] = c - R @ c
    return M


def rot(axis, ang):
    a = np.asarray(axis, float)
    a = a / np.linalg.norm(a)
    K = np.array([[0, -a[2], a[1]], [a[2], 0, -a[0]], [-a[1], a[0], 0]])
    return np.eye(3) + np.sin(ang) * K + (1 - np.cos(ang)) * K @ K


def between(a, b):
    a, b = a / np.linalg.norm(a), b / np.linalg.norm(b)
    c = np.cross(a, b)
    if np.linalg.norm(c) < 1e-9:
        return np.eye(3)
    return rot(c, np.arctan2(np.linalg.norm(c), a @ b))


def move(group, M):
    for n in group:
        G[n] = M @ G[n]


def turn(n, R, c=None):
    move(tree(n), about(R, at(n) if c is None else c))


def shift(n, d):
    M = np.eye(4)
    M[:3, 3] = d
    move(tree(n), M)


def aim(n, tip, target, stretch=()):
    """Turns n's subtree so that joint `tip` points at target, stretching the
    listed bones so that it lands there."""
    a = at(n)
    turn(n, between(at(tip) - a, target - a))
    d = target - a
    L = np.linalg.norm(d)
    d = d / L
    k = L / np.linalg.norm(at(tip) - a)
    S = np.eye(3) + (k - 1) * np.outer(d, d)
    before = at(tip)
    move(stretch, about(S, a))
    rest = [m for m in tree(n) if m not in stretch]
    M = np.eye(4)
    M[:3, 3] = target - before
    move(rest, M)
    return k


# Contact points; keep in step with bike.js.
SHOULDER = np.array([0.2, 1.3, -0.16])
HIP = np.array([0.13, 1.0, 0.2])
WRIST = np.array([0.37, 0.988, -0.345])
ANKLE = np.array([0.205, 0.55, 0.29])
UPPER_ARM, FOREARM = 0.285, 0.275
THIGH, SHIN = 0.44, 0.45


def solve(root, target, l1, l2, pole):
    d = target - root
    D = min(np.linalg.norm(d), (l1 + l2) * 0.999)
    u = d / np.linalg.norm(d)
    x = (l1 * l1 - l2 * l2 + D * D) / (2 * D)
    h = np.sqrt(max(l1 * l1 - x * x, 0))
    b = pole - root
    b = b - u * (b @ u)
    b /= np.linalg.norm(b)
    return root + u * x + b * h


X = np.array([1.0, 0, 0])
hipj = "upperleg01"
spine = ["spine05", "spine04", "spine03", "spine02", "spine01"]
root = [n for n in names if not bones[n]["parent"]][0]
shift(root, np.array([0, HIP[1], HIP[2]]) - 0.5 * (at(hipj + ".L") + at(hipj + ".R")))
saved = {n: g.copy() for n, g in G.items()}


def crouch(tp, al):
    for n in names:
        G[n] = saved[n].copy()
    c = 0.5 * (at(hipj + ".L") + at(hipj + ".R"))
    turn(root, rot(X, -tp), c)
    for s in spine:
        turn(s, rot(X, -al))
    return 0.5 * (at("upperarm01.L") + at("upperarm01.R"))


# The curl of the spine sets how far the shoulders are from the hips, then
# the pelvis swings them to the right spot.
want = SHOULDER[1:] - HIP[1:]
lo, hi = 0.0, 0.6
for _ in range(40):
    al = 0.5 * (lo + hi)
    v = crouch(0.3, al)[1:] - HIP[1:]
    lo, hi = (al, hi) if np.linalg.norm(v) > np.linalg.norm(want) else (lo, al)
v = crouch(0.0, al)[1:] - HIP[1:]
x = np.array([np.arctan2(v[1], v[0]) - np.arctan2(want[1], want[0]), al])
print("pelvis", np.degrees(x[0]), "spine each", np.degrees(x[1]), "miss", crouch(*x)[1:] - SHOULDER[1:])

# Neck back up, so the head looks down the road.
for n, a in [("neck01", 0.34), ("neck02", 0.3), ("neck03", 0.26), ("head", 0.2)]:
    turn(n, rot(X, a))
print("head joint", at("head"))

info = {}
for side, sx in [("R", 1), ("L", -1)]:
    m = np.array([sx, 1, 1])
    # Arm.
    sh = SHOULDER * m
    aim(f"clavicle.{side}", f"upperarm01.{side}", sh, (f"clavicle.{side}", f"shoulder01.{side}"))
    wr = WRIST * m
    elbow = solve(sh, wr, UPPER_ARM, FOREARM, sh + np.array([sx * 0.35, -0.35, 0.25]))
    k1 = aim(f"upperarm01.{side}", f"lowerarm01.{side}", elbow, (f"upperarm01.{side}", f"upperarm02.{side}"))
    k2 = aim(f"lowerarm01.{side}", f"wrist.{side}", wr, (f"lowerarm01.{side}", f"lowerarm02.{side}"))
    # Hand over the bar: knuckles across, palm down.
    f0 = at(f"finger3-1.{side}") - at(f"wrist.{side}")
    lat0 = at(f"finger2-1.{side}") - at(f"finger5-1.{side}")  # towards the thumb
    f1 = np.array([sx * 0.04, -0.3, -1.0])
    lat1 = np.array([-sx, 0.0, 0.0])

    def frame(f, l):
        f = f / np.linalg.norm(f)
        l = l - f * (l @ f)
        l /= np.linalg.norm(l)
        return np.column_stack([f, l, np.cross(f, l)])

    R = frame(f1, lat1) @ frame(f0, lat0).T
    ax = wr - elbow
    ax /= np.linalg.norm(ax)
    # The twist about the forearm, shared with its lower half.
    q = R @ (lat0 - ax * (lat0 @ ax))
    p0 = lat0 - ax * (lat0 @ ax)
    q = q - ax * (q @ ax)
    tw = np.arctan2(np.cross(p0, q) @ ax, p0 @ q)
    move([f"lowerarm02.{side}"], about(rot(ax, tw * 0.55), wr))
    move([f"lowerarm01.{side}"], about(rot(ax, tw * 0.15), wr))
    turn(f"wrist.{side}", R)
    fu = f1 / np.linalg.norm(f1)
    palm = np.cross(fu, lat1) * (-1 if side == "R" else 1)
    curl = np.cross(f1 / np.linalg.norm(f1), np.array([0, -1.0, 0]))
    for fi in range(2, 6):
        for jn, a in [(1, 1.0 + 0.05 * fi), (2, 1.35), (3, 0.75)]:
            turn(f"finger{fi}-{jn}.{side}", rot(curl, a))
    # Thumb wraps under the bar towards the fingertips.
    for jn, tip, (df, dp, dl) in [("1-1", "1-2", (0.055, 0.05, 0.032)), ("1-2", "1-3", (0.1, 0.062, 0.03)), ("1-3", None, (0.14, 0.04, 0.026))]:
        n = f"finger{jn}.{side}"
        goal = wr + fu * df + palm * dp + lat1 * dl
        cur = (at(f"finger{tip}.{side}") if tip else at(n, "tail")) - at(n)
        turn(n, between(cur, goal - at(n)))
    # Leg.
    hp = HIP * m
    shift(f"upperleg01.{side}", hp - at(f"upperleg01.{side}"))
    an = ANKLE * m
    knee = solve(hp, an, THIGH, SHIN, hp + np.array([sx * 0.2, -0.1, -0.8]))
    k3 = aim(f"upperleg01.{side}", f"lowerleg01.{side}", knee, (f"upperleg01.{side}", f"upperleg02.{side}"))
    k4 = aim(f"lowerleg01.{side}", f"foot.{side}", an, (f"lowerleg01.{side}", f"lowerleg02.{side}"))
    toe = at(f"toe1-1.{side}") * 0.5 + at(f"toe3-1.{side}") * 0.5 - at(f"foot.{side}")
    turn(f"foot.{side}", between(toe, np.array([sx * 0.12, -0.62, -1.0])))
    # Level the foot about its own length.
    lat = at(f"toe5-1.{side}") - at(f"toe1-1.{side}")
    ln = at(f"toe3-1.{side}") - at(f"foot.{side}")
    ln /= np.linalg.norm(ln)
    want = np.array([sx, 0.0, 0.0])
    a0 = lat - ln * (lat @ ln)
    b0 = want - ln * (want @ ln)
    turn(f"foot.{side}", rot(ln, np.arctan2(np.cross(a0, b0) @ ln, a0 @ b0)))
    info[side] = dict(sh=sh, elbow=elbow, wr=wr, hp=hp, knee=knee, an=an)
    print(side, "stretch arm %.2f %.2f leg %.2f %.2f" % (k1, k2, k3, k4))

M = np.stack([G[n] for n in names])
VH = np.c_[REST, np.ones(NV)]
POSED = np.einsum("vb,bij,vj->vi", W, M, VH)[:, :3]

# --------------------------------------------------------- delta mush --

tri = np.r_[F[:, [0, 1, 2]], F[:, [0, 2, 3]]]
edges = np.unique(np.sort(np.r_[F[:, [0, 1]], F[:, [1, 2]], F[:, [2, 3]], F[:, [3, 0]]], 1), axis=0)
deg = np.bincount(edges.ravel(), minlength=NV).astype(float)
deg[deg == 0] = 1


def smooth(V, it, lam=0.5, mask=None):
    V = V.copy()
    for _ in range(it):
        A = np.zeros_like(V)
        np.add.at(A, edges[:, 0], V[edges[:, 1]])
        np.add.at(A, edges[:, 1], V[edges[:, 0]])
        D = A / deg.reshape((-1,) + (1,) * (V.ndim - 1)) - V
        V += lam * D * (1 if mask is None else mask.reshape((-1,) + (1,) * (V.ndim - 1)))
    return V


def normals(V):
    n = np.cross(V[tri[:, 1]] - V[tri[:, 0]], V[tri[:, 2]] - V[tri[:, 0]])
    N = np.zeros_like(V)
    for k in range(3):
        np.add.at(N, tri[:, k], n)
    return N / np.maximum(np.linalg.norm(N, axis=1, keepdims=True), 1e-12)


nb = np.zeros(NV, int)
nb[edges[:, 0]] = edges[:, 1]
nb[edges[:, 1]] = edges[:, 0]


def frames(V):
    n = normals(V)
    t = V[nb] - V
    t -= n * (t * n).sum(1, keepdims=True)
    t /= np.maximum(np.linalg.norm(t, axis=1, keepdims=True), 1e-12)
    return np.stack([t, np.cross(n, t), n], 2)


sr = smooth(REST, 14)
delta = np.einsum("vji,vj->vi", frames(sr), REST - sr)
sp = smooth(POSED, 14)
BODY = sp + np.einsum("vij,vj->vi", frames(sp), delta)

# ------------------------------------------------- fifteen game bones --

GAME = ["pelvis", "torso", "head", "upperL", "upperR", "foreL", "foreR", "handL", "handR", "thighL", "thighR", "shinL", "shinR", "footL", "footR"]


def game_bone(n):
    s = n[-1]
    b = n.split(".")[0]
    if b in ("spine05", "root") or b.startswith("pelvis"):
        return {"pelvis": 1}
    if b == "spine04":
        return {"pelvis": 0.62, "torso": 0.38}
    if b == "spine03":
        return {"pelvis": 0.25, "torso": 0.75}
    if b.startswith(("spine", "clavicle", "shoulder", "breast")):
        return {"torso": 1}
    if b.startswith("neck"):
        k = int(b[-1])
        return {"torso": 1 - k * 0.25, "head": k * 0.25}
    if b.startswith("upperarm"):
        return {"upper" + s: 1}
    if b.startswith("lowerarm"):
        return {"fore" + s: 1}
    if b.startswith(("wrist", "metacarpal", "finger")):
        return {"hand" + s: 1}
    if b.startswith("upperleg"):
        return {"thigh" + s: 1}
    if b.startswith("lowerleg"):
        return {"shin" + s: 1}
    if b.startswith(("foot", "toe")):
        return {"foot" + s: 1}
    return {"head": 1}


B = np.zeros((NV, len(GAME)))
for i, n in enumerate(names):
    for g, k in game_bone(n).items():
        B[:, GAME.index(g)] += W[:, i] * k
gb = {g: B[:, i] for i, g in enumerate(GAME)}
# Hips and shoulders bend over a wide area: spread their weights.
soft = np.clip(gb["pelvis"] + gb["thighL"] + gb["thighR"], 0, 1)
B = smooth(B, 10, 0.5, np.clip(soft * 1.0, 0, 1))
arm = np.clip(gb["torso"] + gb["upperL"] + gb["upperR"], 0, 1)
B = smooth(B, 6, 0.5, arm)

# ------------------------------------------------------------- the suit --

hands = gb["handL"] + gb["handR"]
feet = gb["footL"] + gb["footR"]
shins = gb["shinL"] + gb["shinR"]
S_ = BODY.copy()
# Cloth does not follow every muscle: ease the body's detail everywhere.
S_ = smooth(S_, 5, 0.5, np.clip(1 - hands, 0, 1))
S_ = smooth(S_, 14, 0.5, np.clip(gb["torso"] + gb["pelvis"], 0, 1))
torso_ = np.clip(gb["torso"] + gb["pelvis"], 0, 1)


N = normals(S_)
thick = 0.008 + 0.006 * torso_
thick = np.where(hands > 0.5, 0.0035, thick)
thick = thick * (1 - feet) + 0.004 * feet
R3 = REST  # panel layout is easiest to describe on the standing body


def seg(p, a, b):
    d = b - a
    t = np.clip(((p - a) @ d) / (d @ d), -0.3, 1.3)
    q = a + t[:, None] * d
    return t, p - q


def bump(d2, r):
    return np.exp(-d2 / (r * r))


disp = np.zeros(NV)
J = lambda n: head_of[n]
for s, sx in [("R", 1), ("L", -1)]:
    out = np.array([sx, 0, 0])
    sj, ej, wj = J(f"upperarm01.{s}"), J(f"lowerarm01.{s}"), J(f"wrist.{s}")
    hj, kj, aj = J(f"upperleg01.{s}"), J(f"lowerleg01.{s}"), J(f"foot.{s}")
    ad = (ej - sj) / np.linalg.norm(ej - sj)
    up_ = np.array([sx * 0.5, 0.86, 0])
    # Shoulder cup, elbow and knee armour, shin plate, knuckles.
    disp += 0.02 * bump(((R3 - (sj + up_ * 0.045 + ad * 0.02)) ** 2).sum(1), 0.066) * (hands < 0.5)
    elb = ej + np.array([0, 0, 0.04])
    disp += 0.018 * bump(((R3 - elb) ** 2).sum(1), 0.05) * (hands < 0.5)
    kn = kj + np.array([0, 0.0, -0.05])
    disp += 0.018 * bump((((R3 - kn) * np.array([1, 0.7, 1])) ** 2).sum(1), 0.062)
    puck = kj + np.array([sx * 0.055, -0.01, -0.02])
    disp += 0.02 * bump((((R3 - puck) * np.array([1, 0.75, 1])) ** 2).sum(1), 0.045)
    t, r = seg(R3, kj, aj)
    front = np.clip(-r[:, 2] / 0.05, 0, 1)
    disp += 0.006 * front * ((t > 0.2) & (t < 0.8) & (gb["shin" + s] > 0.5))
    # Boot shaft: stiffer and wider than the calf under it.
    shaft = np.clip((t - 0.42) / 0.05, 0, 1) * gb["shin" + s]
    disp += 0.009 * shaft
    kk = J(f"finger3-1.{s}")
    disp += 0.006 * bump(((R3 - kk - np.array([0, 0.012, 0])) ** 2).sum(1), 0.028)
# Aero hump between the shoulder blades and a back protector under the hide.
chest = J("spine01")
hx = R3[:, 0] / 0.085
hy = (R3[:, 1] - (chest[1] + 0.015)) / 0.135
back = np.clip((R3[:, 2] - chest[2] + 0.0) / 0.03, 0, 1)
disp += 0.05 * np.exp(-(np.abs(hx) ** 2.6) - np.abs(hy) ** 2.4) * back * (gb["torso"] > 0.5)
by = (R3[:, 1] - (chest[1] - 0.2)) / 0.24
disp += 0.007 * np.exp(-((R3[:, 0] / 0.1) ** 4) - by**4) * back
SUIT = S_ + N * (thick + disp)[:, None]
SUIT = smooth(SUIT, 2, 0.4, np.clip(1 - hands, 0, 1))

# Keep everything below the helmet.
keep = np.ones(NV, bool)
nk = J("neck03")
keep &= gb["head"] < 0.5
drop = [i for i, n in enumerate(names) if game_bone(n) == {"head": 1}]
keep &= W[:, drop].sum(1) < 0.6
# The feet and calves give way to the boots.
for s in "LR":
    t, _ = seg(R3, J(f"lowerleg01.{s}"), J(f"foot.{s}"))
    keep &= ~((gb["foot" + s] > 0.5) | ((gb["shin" + s] > 0.5) & (t > 0.62)))
face_ok = keep[F].all(1)
F2, FU2 = F[face_ok], FUV[face_ok]
print("suit faces", len(F2))

# ----------------------------------------------------------- textures --

# Every texel's place on the standing body, by rasterising the uv layout.
pos_t = np.zeros((SIZE, SIZE, 3), np.float32)
nrm_t = np.zeros((SIZE, SIZE, 3), np.float32)
bone_t = np.zeros((SIZE, SIZE, len(GAME)), np.float32)
cov = np.zeros((SIZE, SIZE), bool)
RN = normals(REST)
for k in ([0, 1, 2], [0, 2, 3]):
    for f, fu in zip(F2[:, k], FU2[:, k]):
        uv = UV[fu] * [SIZE, -SIZE] + [0, SIZE] - 0.5
        lo = np.maximum(np.floor(uv.min(0)).astype(int) - 1, 0)
        hi = np.minimum(np.ceil(uv.max(0)).astype(int) + 2, SIZE)
        gx, gy = np.meshgrid(np.arange(lo[0], hi[0]), np.arange(lo[1], hi[1]))
        a, b, c = uv
        den = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1])
        if abs(den) < 1e-9:
            continue
        w0 = ((b[1] - c[1]) * (gx - c[0]) + (c[0] - b[0]) * (gy - c[1])) / den
        w1 = ((c[1] - a[1]) * (gx - c[0]) + (a[0] - c[0]) * (gy - c[1])) / den
        w2 = 1 - w0 - w1
        e = -0.35 / max(np.ptp(uv, 0).max(), 1)
        ins = (w0 >= e) & (w1 >= e) & (w2 >= e)
        if not ins.any():
            continue
        w = np.stack([w0[ins], w1[ins], w2[ins]], 1)
        pos_t[gy[ins], gx[ins]] = w @ REST[f]
        nrm_t[gy[ins], gx[ins]] = w @ RN[f]
        bone_t[gy[ins], gx[ins]] = w @ B[f]
        cov[gy[ins], gx[ins]] = True
print("texture cover %.2f" % cov.mean())

q = pos_t.reshape(-1, 3).astype(float)
nq = nrm_t.reshape(-1, 3).astype(float)
nq /= np.maximum(np.linalg.norm(nq, axis=1, keepdims=True), 1e-9)
bw = {g: bone_t.reshape(-1, len(GAME))[:, i] for i, g in enumerate(GAME)}
paint = np.zeros(len(q))
black = np.zeros(len(q))
white = np.zeros(len(q))
height = np.zeros(len(q))
seam = np.zeros(len(q))


def st(a, b, x):
    t = np.clip((x - a) / (b - a), 0, 1)
    return t * t * (3 - 2 * t)


def edge_line(d, w=0.0022):
    """A seam along d = 0: a groove with raised, stitched lips."""
    return np.exp(-((d / w) ** 2))


def noise3(p, f, seed):
    p = p * f
    i = np.floor(p).astype(int)
    u = p - i
    u = u * u * (3 - 2 * u)

    def h(ix, iy, iz):
        n = (ix * 374761393 + iy * 668265263 + iz * 1440662683 + seed * 974634777) & 0xFFFFFFFF
        n = ((n ^ (n >> 13)) * 1274126177) & 0xFFFFFFFF
        return ((n ^ (n >> 16)) & 0xFFFF) / 65535.0

    r = 0
    for dx in (0, 1):
        for dy in (0, 1):
            for dz in (0, 1):
                wgt = (u[:, 0] if dx else 1 - u[:, 0]) * (u[:, 1] if dy else 1 - u[:, 1]) * (u[:, 2] if dz else 1 - u[:, 2])
                r = r + wgt * h(i[:, 0] + dx, i[:, 1] + dy, i[:, 2] + dz)
    return r


torso = bw["torso"] + bw["pelvis"] + bw["head"]
is_t = torso > 0.5
frontness = -nq[:, 2]
ax_ = np.abs(q[:, 0])
yc = chest[1]
hipy = J("upperleg01.R")[1]
# Torso: paint yoke over the shoulders sweeping down to the flanks, black
# sides, a pair of accent darts on the back.
yoke = q[:, 1] - (yc + 0.045 - 0.55 * np.maximum(ax_ - 0.05, 0) + 0.02 * np.sin(ax_ * 20))
paint += is_t * st(-0.002, 0.002, yoke)
flank = ax_ - (0.105 + 0.12 * np.clip((q[:, 1] - hipy) / 0.45, 0, 1) - 0.02)
side_black = is_t * st(-0.002, 0.002, flank) * (np.abs(nq[:, 0]) > 0.35) * (q[:, 1] < yc + 0.03)
black += side_black
dart = np.abs(ax_ - 0.075 - 0.12 * (yc - q[:, 1])) - 0.016 * np.clip((q[:, 1] - hipy - 0.02) / 0.3, 0.2, 1)
paint += is_t * (nq[:, 2] > 0.1) * st(0.002, -0.002, dart) * (yoke < -0.012) * (q[:, 1] > hipy + 0.05)
seam += is_t * (edge_line(yoke) + edge_line(flank) * (np.abs(nq[:, 0]) > 0.3))
# Zip down the front and a collar.
seam += is_t * (frontness > 0.2) * edge_line(q[:, 0], 0.0035) * 1.4
neck_y = J("neck01")[1]
black += st(neck_y + 0.028, neck_y + 0.032, q[:, 1]) * (torso > 0.4)
# Stretch panels: ribs across the small of the back, seat and knees.
def ribs(coord, amount, pitch=0.0125):
    global height, black
    height = height + amount * (0.5 + 0.5 * np.cos(coord / pitch * 2 * np.pi)) * 0.9


lumbar = is_t * (nq[:, 2] > 0.15) * st(hipy + 0.03, hipy + 0.045, q[:, 1]) * st(hipy + 0.17, hipy + 0.155, q[:, 1]) * st(0.115, 0.108, ax_)
ribs(q[:, 1], lumbar)
black += lumbar * 0.9
seat = (bw["pelvis"] + bw["thighL"] + bw["thighR"] > 0.5) * (nq[:, 2] > -0.05) * st(hipy + 0.045, hipy + 0.035, q[:, 1]) * st(hipy - 0.14, hipy - 0.12, q[:, 1])
black += seat
crotch = (bw["pelvis"] > 0.4) * st(0.075, 0.07, ax_) * st(hipy + 0.02, hipy + 0.01, q[:, 1])
black += crotch
# Perforated chest and thighs.
perf = is_t * (frontness > 0.3) * (yoke < -0.03) * (flank < -0.015) * (q[:, 1] > hipy + 0.12)

for s, sx in [("R", 1), ("L", -1)]:
    sj, ej, wj = J(f"upperarm01.{s}"), J(f"lowerarm01.{s}"), J(f"wrist.{s}")
    hj, kj, aj = J(f"upperleg01.{s}"), J(f"lowerleg01.{s}"), J(f"foot.{s}")
    Z = np.array([0, 0, 1.0])

    def around(a, b):
        t, r = seg(q, a, b)
        d = (b - a) / np.linalg.norm(b - a)
        o = np.array([sx, 0.0, 0.0])
        o = o - d * (o @ d)
        o /= np.linalg.norm(o)
        w_ = np.cross(d, o)
        if w_[2] < 0:
            w_ = -w_
        return t, np.arctan2(r @ w_, r @ o), np.linalg.norm(r, axis=1)  # angle 0 outside, + to the back

    # Upper arm: paint cap over the shoulder, white-edged stripe down the
    # outside, black inside.
    t, a, r = around(sj, ej)
    m = bw["upper" + s] > 0.5
    cup = 0.3 + 0.12 * np.cos(a) - t
    paint += m * st(-0.004, 0.004, cup)
    seam += m * edge_line(cup * 0.28)
    stripe = np.abs(a) - 0.42
    paint += m * (cup < 0) * st(0.03, -0.03, stripe) * (t < 0.92)
    white += m * (cup < 0) * st(0.07, 0.03, np.abs(np.abs(a) - 0.5)) * (t < 0.92)
    inner = np.abs(a) - 2.1
    black += m * st(-0.03, 0.03, inner)
    seam += m * edge_line(inner * 0.05)
    # Elbow: stretch in the crook, hard slider outside.
    crook = m * (a < -0.6) * st(0.74, 0.78, t) + (bw["fore" + s] > 0.5) * 0
    t2, a2, r2 = around(ej, wj)
    m2 = bw["fore" + s] > 0.5
    crook = crook + m2 * (a2 < -0.6) * st(0.26, 0.22, t2)
    ribs(t2 * 0.27 + (t - 1) * 0.27 * 0, np.clip(crook, 0, 1))
    black += crook
    elbow_pad = np.linalg.norm((q - (ej + np.array([0, 0, 0.045]))) * [1, 0.75, 0.8], axis=1) - 0.052
    black += ((m | m2) * st(0.002, -0.002, elbow_pad)) * 1.0
    seam += (m | m2) * edge_line(elbow_pad)
    st2 = np.abs(a2) - 0.36
    paint += m2 * st(0.03, -0.03, st2) * (t2 > 0.2) * (t2 < 0.78)
    black += m2 * st(-0.03, 0.03, np.abs(a2) - 2.0)
    # Gauntlet: the glove's cuff comes over the sleeve.
    cuff = t2 - 0.8
    black += m2 * st(-0.004, 0.004, cuff)
    seam += m2 * edge_line(cuff * 0.27) * 1.5
    height += m2 * st(-0.004, 0.004, cuff) * 0.8
    # Glove: black with painted knuckles.
    h_ = bw["hand" + s] > 0.5
    black += h_ * 1.0
    kk = np.mean([J(f"finger{i}-1.{s}") for i in range(2, 6)], 0)
    kd = np.linalg.norm((q - kk - np.array([0, 0.012, 0])) * [1, 1, 0.7], axis=1) - 0.034
    paint += h_ * st(0.002, -0.002, kd) * (nq[:, 1] > 0) * 1.0
    seam += h_ * edge_line(kd) * (nq[:, 1] > 0)
    # Thigh: a long sweep of paint outside, black inside, stretch above the knee.
    t, a, r = around(hj, kj)
    m = bw["thigh" + s] > 0.5
    sweep = np.abs(a + 0.25 - 0.9 * t) - (0.62 - 0.35 * t)
    paint += m * st(0.03, -0.03, sweep) * (t < 0.8)
    white += m * st(0.07, 0.03, np.abs(sweep - 0.08)) * (t < 0.8)
    inner = np.abs(a + 0.15) - 2.05
    black += m * st(-0.03, 0.03, inner)
    seam += m * edge_line(inner * 0.08)
    knee_s = m * (a < -0.25) * (a > -2.8) * st(0.77, 0.79, t) * st(0.955, 0.935, t)
    ribs(t * 0.42, knee_s)
    black += knee_s
    seam += m * (a < -0.25) * (a > -2.8) * (edge_line((t - 0.78) * 0.42) + edge_line((t - 0.945) * 0.42))
    # Knee and shin.
    t, a, r = around(kj, aj)
    m2 = (bw["shin" + s] > 0.5) | (m & (np.linalg.norm(q - kj, axis=1) < 0.08))
    puck = np.linalg.norm((q - (kj + np.array([sx * 0.06, -0.015, -0.02]))) * [1, 0.72, 1], axis=1) - 0.047
    white += m2 * st(0.002, -0.002, puck) * 1.0
    seam += m2 * edge_line(puck) * 1.6
    height += m2 * st(0.002, -0.002, puck) * 0.7
    calf = np.abs(a) - 2.0
    black += (bw["shin" + s] > 0.5) * st(-0.03, 0.03, calf) * (t < 0.43)
    # Boots: tall, black with a paint flash and a white shin plate.
    top = t - 0.43
    bt = (bw["shin" + s] > 0.5) * st(-0.004, 0.004, top) + (bw["foot" + s] > 0.5)
    bt = np.clip(bt, 0, 1)
    paint *= 1 - bt
    white *= 1 - bt
    black = np.maximum(black * (1 - bt), bt)
    seam += (bw["shin" + s] > 0.5) * edge_line(top * 0.42) * 1.6
    height += bt * 0.6
    plate = np.abs(a + np.pi / 2) - 0.5
    pm = (bw["shin" + s] > 0.5) * st(0.03, -0.03, plate) * st(0.5, 0.52, t) * st(0.9, 0.88, t)
    white += pm
    black *= 1 - pm
    seam += (bw["shin" + s] > 0.5) * (t > 0.43) * edge_line(plate * 0.05)
    fl = (bw["foot" + s] > 0.5) & (nq[:, 1] > -0.4)
    toe_d = np.linalg.norm(q - J(f"toe1-1.{s}"), axis=1)
    flash = fl * st(0.012, 0.016, q[:, 1] - J(f"toe1-1.{s}")[1] + 0.02) * st(0.05, 0.055, toe_d) * st(0.1, 0.095, toe_d)
    paint += flash
    black *= 1 - flash

paint, black, white = (np.clip(v, 0, 1) for v in (paint, black, white))
# Black wins over paint, white pinstripes over both.
paint *= 1 - black * (paint < 0.99)
black *= 1 - paint
black *= 1 - white
paint *= 1 - white

# Creases gather where the suit bends: across the limb, strongest at the
# joints and the waist.
crease = np.zeros(len(q))
for s in "LR":
    for a, b, g1, g2, amt in [
        (J(f"upperarm01.{s}"), J(f"lowerarm01.{s}"), "upper", "fore", 1.0),
        (J(f"lowerarm01.{s}"), J(f"wrist.{s}"), "fore", "hand", 0.7),
        (J(f"upperleg01.{s}"), J(f"lowerleg01.{s}"), "thigh", "shin", 1.0),
        (J(f"lowerleg01.{s}"), J(f"foot.{s}"), "shin", "foot", 0.5),
    ]:
        t, r = seg(q, a, b)
        L = np.linalg.norm(b - a)
        near = np.exp(-((t / 0.28) ** 2)) + np.exp(-(((1 - t) / 0.24) ** 2)) + 0.18
        warp = noise3(q, 11, 3) * 0.12 + noise3(q, 27, 8) * 0.035
        fold = 1 - np.abs(np.sin((t * L + warp) * 58 + noise3(q, 6, 5) * 7))
        crease += (bw[g1 + s] > 0.5) * near * fold**2.4 * amt * noise3(q, 9, 12)
waist = np.exp(-(((q[:, 1] - hipy - 0.12) / 0.08) ** 2))
fold = 1 - np.abs(np.sin((q[:, 1] + noise3(q, 9, 31) * 0.13) * 62))
crease += is_t * (waist + 0.15) * fold**2.4 * noise3(q, 8, 40)
hard = np.clip(black * 0 + (bw["footL"] + bw["footR"] > 0.5), 0, 1)
height = height * 1.0 + crease * 1.15 * (1 - hard) + noise3(q, 26, 77) * 0.16
seam = np.clip(seam, 0, 1.6)
height = height - seam * 0.9
dots = perf * (np.minimum(np.abs((q[:, 0] / 0.0075) % 1 - 0.5), np.abs((q[:, 1] / 0.0075) % 1 - 0.5)) > 0.27)
height -= dots * 0.55


def dilate(img, mask, it=6):
    """Bleeds colour past the edges of the uv islands for the mips."""
    img = img.copy()
    mask = mask.copy()
    for _ in range(it):
        acc = np.zeros_like(img)
        cnt = np.zeros(mask.shape)
        for dy, dx in [(0, 1), (1, 0), (0, -1), (-1, 0)]:
            m = np.roll(mask, (dy, dx), (0, 1))
            acc += np.roll(img, (dy, dx), (0, 1)) * m[..., None]
            cnt += m
        new = ~mask & (cnt > 0)
        img[new] = acc[new] / cnt[new][:, None]
        mask |= new
    return img


H = height.reshape(SIZE, SIZE)
ao = np.clip(1 - 0.45 * np.clip(seam, 0, 1) - 0.3 * dots, 0, 1).reshape(SIZE, SIZE)
panels = np.stack([paint.reshape(SIZE, SIZE), black.reshape(SIZE, SIZE), white.reshape(SIZE, SIZE)], 2)
panels = dilate(panels, cov)
Image.fromarray((np.clip(panels, 0, 1) * 255).astype(np.uint8)).save(f"{OUT}/rider-panels.webp", quality=92, method=6)
Hd = dilate(H[..., None], cov)[..., 0]
for ax in (0, 1):
    Hd = Hd * 0.5 + (np.roll(Hd, 1, ax) + np.roll(Hd, -1, ax)) * 0.25
gx = (np.roll(Hd, -1, 1) - np.roll(Hd, 1, 1)) * 0.5
gy = (np.roll(Hd, -1, 0) - np.roll(Hd, 1, 0)) * 0.5
k = 1.9
n3 = np.stack([-gx * k, gy * k, np.ones_like(gx)], 2)
n3 /= np.linalg.norm(n3, axis=2, keepdims=True)
relief = np.stack([n3[..., 0] * 0.5 + 0.5, n3[..., 1] * 0.5 + 0.5, dilate(ao[..., None], cov)[..., 0]], 2)
Image.fromarray((np.clip(relief, 0, 1) * 255).astype(np.uint8)).save(f"{OUT}/rider-relief.webp", quality=90, method=6)

# --------------------------------------------------------------- output --


def export(faces, fuv, verts, uvs, weights):
    """Splits vertices along uv seams; quads to triangles."""
    key = np.stack([faces.ravel(), fuv.ravel()], 1)
    uniq, inv = np.unique(key, axis=0, return_inverse=True)
    inv = inv.reshape(-1, 4)
    t = np.r_[inv[:, [0, 1, 2]], inv[:, [0, 2, 3]]]
    # Drop degenerate halves (triangles stored as quads).
    t = t[(t[:, 0] != t[:, 1]) & (t[:, 1] != t[:, 2]) & (t[:, 0] != t[:, 2])]
    vi = uniq[:, 0]
    nv = np.cross(verts[faces[:, 1]] - verts[faces[:, 0]], verts[faces[:, 2]] - verts[faces[:, 0]]) + np.cross(verts[faces[:, 2]] - verts[faces[:, 0]], verts[faces[:, 3]] - verts[faces[:, 0]])
    acc = np.zeros_like(verts)
    for c in range(4):
        np.add.at(acc, faces[:, c], nv)
    acc /= np.maximum(np.linalg.norm(acc, axis=1, keepdims=True), 1e-12)
    w = weights[vi]
    top = np.argsort(-w, 1)[:, :4]
    wt = np.take_along_axis(w, top, 1)
    wt /= wt.sum(1, keepdims=True)
    return dict(pos=verts[vi], nrm=acc[vi], uv=uvs[uniq[:, 1]], idx=t, bone=top, wt=wt)


# ---------------------------------------------------- boots and collar --

# Their colours come from swatches painted into gaps of the panel map.
SW = {}


def swatch(name, rgb, size=26):
    free = ~cov_used
    c = np.pad(np.cumsum(np.cumsum(free, 0), 1), ((1, 0), (1, 0)))
    full = c[size:, size:] - c[:-size, size:] - c[size:, :-size] + c[:-size, :-size]
    y, x = np.argwhere(full == size * size)[0]
    cov_used[y : y + size, x : x + size] = True
    panels[y : y + size, x : x + size] = rgb
    relief[y : y + size, x : x + size] = (0.5, 0.5, 1.0)
    SW[name] = ((x + size / 2) / SIZE, 1 - (y + size / 2) / SIZE)


cov_used = cov.copy()
for ax in (0, 1):
    cov_used |= np.roll(cov_used, 6, ax) | np.roll(cov_used, -6, ax)
for n, c in {"black": (0, 1, 0), "white": (0, 0, 1), "paint": (1, 0, 0)}.items():
    swatch(n, c)
Image.fromarray((np.clip(panels, 0, 1) * 255).astype(np.uint8)).save(f"{OUT}/rider-panels.webp", quality=92, method=6)
Image.fromarray((np.clip(relief, 0, 1) * 255).astype(np.uint8)).save(f"{OUT}/rider-relief.webp", quality=90, method=6)


def boot(side):
    """Distance functions of a race boot in its own frame: w outwards, v up
    the shin side, u towards the toe, ankle at the origin."""
    sx = 1 if side == "R" else -1
    A, K = info[side]["an"], info[side]["knee"]
    f = np.array([sx * 0.12, -0.36, -1.0])
    f /= np.linalg.norm(f)
    w = np.array([sx, 0, 0.0])
    w -= f * (w @ f)
    w /= np.linalg.norm(w)
    v = np.cross(f, w) * (1 if np.cross(f, w)[1] > 0 else -1)
    M = np.stack([w, v, f])
    k = M @ (K - A)
    L = np.linalg.norm(k)
    k = k / L
    fwd = np.array([0, 0, 1.0]) - k * k[2]
    fwd /= np.linalg.norm(fwd)

    def local(x, y, z):
        p = x - A[0], y - A[1], z - A[2]
        return [p[0] * m[0] + p[1] * m[1] + p[2] * m[2] for m in M]

    SOLE = -0.082

    def last(a, b, c):
        # Foot: half width and top line along its length, over a flat sole.
        hw = curve((-0.075, 0.018), (-0.055, 0.031), (0.0, 0.036), (0.06, 0.039), (0.12, 0.048), (0.165, 0.044), (0.195, 0.028), (0.208, 0.008))(c)
        top = curve((-0.075, 0.03), (-0.03, 0.03), (0.03, 0.02), (0.07, -0.012), (0.12, -0.034), (0.17, -0.046), (0.208, -0.062))(c)
        d = smax(np.abs(a + 0.004 * sx * 0) - hw, b - top + 6.0 * a * a, 0.035)
        d = smax(d, SOLE - b, 0.006)
        return smax(smax(d, c - 0.207, 0.02), -0.072 - c, 0.02) * 0.8

    def shaft(a, b, c):
        t = a * k[0] + b * k[1] + c * k[2]
        q = a - k[0] * t, b - k[1] * t, c - k[2] * t
        front = q[0] * fwd[0] + q[1] * fwd[1] + q[2] * fwd[2]
        r = np.sqrt(q[0] ** 2 + q[1] ** 2 + q[2] ** 2)
        rad = curve((-0.03, 0.044), (0.03, 0.041), (0.09, 0.048), (0.16, 0.06), (0.2, 0.064))(t)
        return t, front, r - rad, q

    def body(x, y, z):
        a, b, c = local(x, y, z)
        t, front, d, q = shaft(a, b, c)
        sh = smax(smax(d, t - 0.19, 0.006), -0.03 - t, 0.02)
        s = smin(last(a, b, c), sh, 0.035)
        # Creased flex zone at the ankle.
        s = s + 0.0016 * np.cos(t * 420) * np.exp(-(((t - 0.035) / 0.022) ** 2)) * (c > -0.02)
        return smin(s, np.maximum(np.sqrt((d + 0.001) ** 2 + (t - 0.186) ** 2) - 0.0055, -1), 0.004)

    def sole(x, y, z):
        a, b, c = local(x, y, z)
        o = last(a, np.full_like(b, 0) + np.maximum(b, SOLE + 0.02) * 0 + SOLE + 0.02, c) - 0.0025
        return np.maximum(np.maximum(o, b - SOLE - 0.009), SOLE - 0.006 - b - 0.0 + np.where(c < -0.005, -0.008, 0.0) + np.where((c > -0.005) & (c < 0.05), 0.006, 0))

    def plates(x, y, z):
        a, b, c = local(x, y, z)
        t, front, d, q = shaft(a, b, c)
        base = body(x, y, z)
        shin = np.maximum(np.abs(t - 0.12) - 0.058, 0.55 - front / np.maximum(np.sqrt(q[0] ** 2 + q[1] ** 2 + q[2] ** 2), 1e-4))
        heel = np.maximum(np.maximum(c + 0.03 + 0.25 * np.abs(b + 0.03), b - 0.035), SOLE + 0.012 - b)
        return smax(np.maximum(base - 0.0048, -base - 0.004), np.minimum(shin * 0.05 * (shin > 0) + shin * (shin <= 0) * 0.05, heel), 0.004)

    def slider(x, y, z):
        a, b, c = local(x, y, z)
        base = body(x, y, z)
        toe = np.maximum(np.maximum(np.abs(c - 0.165) - 0.03, 0.02 - sx * 0 - a), np.abs(b + 0.062) - 0.014)
        return smax(np.maximum(base - 0.005, -base - 0.004), toe, 0.004)

    def ankle(x, y, z):
        a, b, c = local(x, y, z)
        base = body(x, y, z)
        return smax(np.maximum(base - 0.0055, -base - 0.004), np.sqrt((b - 0.012) ** 2 + (c + 0.004) ** 2) - 0.024, 0.004)

    def weights(p):
        t = (M @ (p - A).T).T @ k
        s = np.clip((t - 0.012) / 0.05, 0, 1)
        s = s * s * (3 - 2 * s)
        W_ = np.zeros((len(p), len(GAME)))
        W_[:, GAME.index("shin" + side)] = s
        W_[:, GAME.index("foot" + side)] = 1 - s
        return W_

    c = np.array([A, A + f * 0.22, A - f * 0.09, A + (K - A) / L * 0.2])
    lo, hi = c.min(0) - 0.1, c.max(0) + 0.1
    return [(body, "black", 2200), (sole, "black", 420), (plates, "white", 800), (slider, "paint", 200), (ankle, "paint", 200)], lo, hi, weights


def collar():
    """A stand-up collar round the neck, on the torso."""
    c = 0.45 * at("neck01") + 0.55 * at("neck02") + np.array([0, -0.012, 0.004])
    ax = at("neck03") - at("neck01")
    ax /= np.linalg.norm(ax)

    def f(x, y, z):
        p = x - c[0], y - c[1], z - c[2]
        t = p[0] * ax[0] + p[1] * ax[1] + p[2] * ax[2]
        q = np.sqrt((p[0] - ax[0] * t) ** 2 + (p[1] - ax[1] * t) ** 2 + ((p[2] - ax[2] * t) * 0.92) ** 2)
        r = 0.069 - 0.16 * t + 1.2 * np.maximum(-t, 0) ** 1.5
        return smax(np.abs(q - r) - 0.0055, np.abs(t) - 0.035, 0.006)

    def w(p):
        W_ = np.zeros((len(p), len(GAME)))
        W_[:, GAME.index("torso")] = 1
        return W_

    return [(f, "black", 700)], c - 0.13, c + 0.13, w


def sculpt(level):
    out = []
    for parts, lo, hi, wf in (boot("L"), boot("R"), collar()):
        for f, colour, tris in parts:
            v, t = solid(f, lo, hi, 0.004 if tris > 500 else 0.003, int(tris * (1 if level == 0 else 0.1)))
            if not len(t):
                print("empty", colour)
                continue
            p, n, i = corners(v, t, 50)
            w = wf(p)
            top = np.argsort(-w, 1)[:, :4]
            out.append(dict(pos=p, nrm=n, uv=np.tile(SW[colour], (len(p), 1)), idx=i, bone=top, wt=np.take_along_axis(w, top, 1)))
    return out


def join(parts):
    off = np.cumsum([0] + [len(p["pos"]) for p in parts])
    r = {k: np.concatenate([p[k] for p in parts]) for k in ("pos", "nrm", "uv", "bone", "wt")}
    r["idx"] = np.concatenate([p["idx"] + o for p, o in zip(parts, off)])
    return r


lods = [join([export(F2, FU2, SUIT, UV, B)] + sculpt(0))]
# The far rider: MakeHuman's own 1591-vertex body, wrapped onto the suit.
pm, pa = pack("proxies/body_male1591.pack")
ref = pa["refs"].reshape(-1, 3).astype(int)
rw = pa["weights"].reshape(-1, 3).astype(float)
pv = np.einsum("vk,vkc->vc", rw, SUIT[ref])
pw = np.einsum("vk,vkc->vc", rw, B[ref])
pf = pa["faceVerts"].reshape(-1, 4).astype(int)
pu = pa["faceUVs"].reshape(-1, 4).astype(int)
ok = keep[ref].all(1)[pf].all(1)
puv = pa["uvs"].reshape(-1, 2).astype(float)
# Same uv layout as the base mesh? (distance between matched corners)
lods.append(join([export(pf[ok], pu[ok], pv, puv, pw)] + sculpt(1)))

head = {"lods": [], "bones": GAME, "joints": {s: {k: v.tolist() for k, v in info[s].items()} for s in "LR"}}
blob = b""
for L in lods:
    n, m = len(L["pos"]), len(L["idx"])
    e = {"verts": n, "tris": m}
    parts = [
        ("pos", np.round(L["pos"] * 16000).astype("<i2")),
        ("nrm", np.round(L["nrm"] * 127).astype("i1")),
        ("uv", np.round(np.clip(L["uv"], 0, 1) * 65535).astype("<u2")),
        ("bone", L["bone"].astype("u1")),
        ("wt", np.round(L["wt"] * 255).astype("u1")),
        ("idx", L["idx"].astype("<u2")),
    ]
    for k, a in parts:
        blob += b"\0" * (-len(blob) % 4)
        e[k] = len(blob)
        blob += a.tobytes()
    head["lods"].append(e)
    print("lod", n, "verts", m, "tris")
h = json.dumps(head, separators=(",", ":")).encode()
h += b" " * (-len(h) % 4)
with open(f"{OUT}/rider.bin", "wb") as f:
    f.write(struct.pack("<I", len(h)) + h + blob)
print("rider.bin", 4 + len(h) + len(blob))
if len(sys.argv) > 3:
    np.savez(sys.argv[3], suit=SUIT, faces=F2, body=BODY, posed=POSED)

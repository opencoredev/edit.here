#!/usr/bin/env python3
"""
Builds the photo colour-management fixtures and their expected colours for true-color.mjs.

    uv run --with pillow==13.0.0 --with pillow-heif==1.9.0 \
        python apps/web/bench/make-true-color-fixtures.py [--set main|holdout|all]

Each fixture is a grid of flat colour patches (never a real photo) in one source encoding: an
embedded ICC profile (Display P3, Adobe RGB, ProPhoto, Rec. 2020, sRGB, a CMYK press profile), a
16-bit PNG described by gAMA/cHRM, or a HEIC tagged with nclx or an ICC profile. The ICC profiles
are written here from their published primaries, white points and curves.

The expected colour of each patch is the reference colour-managed conversion of what a decoder
reads from the file (Pillow/libjpeg-turbo, libwebp, libheif; the PNG values are exact): LittleCMS 2
(the system liblcms2, through ctypes) converts the source values to Display P3 with the relative
colorimetric intent and no black point compensation, the result is clipped to the P3 gamut per
channel (the widest gamut browser canvases hold), and LittleCMS converts it to CIELAB (D50). A gAMA/
cHRM PNG is read as the PNG specification describes it: a pure power curve and the cHRM primaries.

Writes apps/web/bench/fixtures/true-color{,-holdout}/ with the files and a manifest.json. These tools
run only when the fixtures are rebuilt; the bench reads the committed files.
"""
import argparse
import ctypes
import io
import json
import math
import os
import random
import struct
import zlib

from PIL import Image
import pillow_heif

pillow_heif.register_heif_opener()

HERE = os.path.dirname(os.path.abspath(__file__))
COLS, ROWS = 6, 4
PATCH = 48
D50 = (0.9642, 1.0, 0.8249)
D65_XY = (0.3127, 0.3290)

# ---------------------------------------------------------------------------
# Colour math


def xy_to_xyz(x, y):
    return (x / y, 1.0, (1 - x - y) / y)


def mat_mul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(3)) for j in range(3)] for i in range(3)]


def mat_vec(a, v):
    return [sum(a[i][k] * v[k] for k in range(3)) for i in range(3)]


def mat_inv(m):
    (a, b, c), (d, e, f), (g, h, i) = m
    det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
    return [
        [(e * i - f * h) / det, (c * h - b * i) / det, (b * f - c * e) / det],
        [(f * g - d * i) / det, (a * i - c * g) / det, (c * d - a * f) / det],
        [(d * h - e * g) / det, (b * g - a * h) / det, (a * e - b * d) / det],
    ]


BRADFORD = [[0.8951, 0.2664, -0.1614], [-0.7502, 1.7135, 0.0367], [0.0389, -0.0685, 1.0296]]


def adapt_to_d50(white_xyz):
    src = mat_vec(BRADFORD, white_xyz)
    dst = mat_vec(BRADFORD, D50)
    scale = [[dst[0] / src[0], 0, 0], [0, dst[1] / src[1], 0], [0, 0, dst[2] / src[2]]]
    return mat_mul(mat_inv(BRADFORD), mat_mul(scale, BRADFORD))


def colorants(primaries, white):
    """RGB to XYZ (D50-adapted, as an ICC profile's rXYZ/gXYZ/bXYZ columns)."""
    cols = [xy_to_xyz(*p) for p in primaries]
    m = [[cols[j][i] for j in range(3)] for i in range(3)]
    w = xy_to_xyz(*white)
    s = mat_vec(mat_inv(m), w)
    m = [[m[i][j] * s[j] for j in range(3)] for i in range(3)]
    return mat_mul(adapt_to_d50(w), m)


# ---------------------------------------------------------------------------
# ICC writers


def s15(v):
    return struct.pack(">i", int(round(v * 65536)))


def pad4(b):
    return b + b"\0" * (-len(b) % 4)


def tag_xyz(x, y, z):
    return b"XYZ " + b"\0" * 4 + s15(x) + s15(y) + s15(z)


def tag_text(version, text):
    if version >= 4:
        u = text.encode("utf-16-be")
        return b"mluc" + b"\0" * 4 + struct.pack(">II", 1, 12) + b"enUS" + struct.pack(">II", len(u), 28) + u
    a = text.encode("ascii") + b"\0"
    return b"desc" + b"\0" * 4 + struct.pack(">I", len(a)) + a + b"\0" * 12 + b"\0" * 67


def tag_cprt(version, text):
    if version >= 4:
        return tag_text(4, text)
    return b"text" + b"\0" * 4 + text.encode("ascii") + b"\0"


def tag_curve(curve):
    kind = curve[0]
    if kind == "gamma":
        return b"curv" + b"\0" * 4 + struct.pack(">IH", 1, int(round(curve[1] * 256))) + b"\0\0"
    if kind == "table":
        values = curve[1]
        return b"curv" + b"\0" * 4 + struct.pack(">I", len(values)) + b"".join(struct.pack(">H", v) for v in values)
    if kind == "para":
        func, params = curve[1], curve[2]
        return b"para" + b"\0" * 4 + struct.pack(">HH", func, 0) + b"".join(s15(p) for p in params)
    raise ValueError(kind)


def build_icc(version, cls, space, pcs, tags):
    """tags: list of (signature, bytes); identical payloads share one offset."""
    count = len(tags)
    offset = 128 + 4 + 12 * count
    table = b""
    data = b""
    seen = {}
    for sig, payload in tags:
        if payload in seen:
            at = seen[payload]
        else:
            at = offset + len(data)
            seen[payload] = at
            data += pad4(payload)
        table += sig.encode("ascii") + struct.pack(">II", at, len(payload))
    body = struct.pack(">I", count) + table + data
    size = 128 + len(body)
    ver = {2: 0x02100000, 4: 0x04300000}[version]
    header = (
        struct.pack(">I", size) + b"\0" * 4 + struct.pack(">I", ver) + cls.encode() + space.encode() + pcs.encode()
        + struct.pack(">6H", 2026, 1, 1, 0, 0, 0) + b"acsp" + b"\0" * 4 + b"\0" * 4 + b"\0" * 8 + b"\0" * 8
        + struct.pack(">I", 0) + s15(D50[0]) + s15(D50[1]) + s15(D50[2]) + b"\0" * 4 + b"\0" * 16 + b"\0" * 28
    )
    assert len(header) == 128
    return header + body


def matrix_trc_icc(version, name, primaries, white, curve):
    m = colorants(primaries, white)
    tags = [
        ("desc", tag_text(version, name)),
        ("cprt", tag_cprt(version, "No copyright, use freely")),
        ("wtpt", tag_xyz(*D50)),
        ("rXYZ", tag_xyz(m[0][0], m[1][0], m[2][0])),
        ("gXYZ", tag_xyz(m[0][1], m[1][1], m[2][1])),
        ("bXYZ", tag_xyz(m[0][2], m[1][2], m[2][2])),
    ]
    trc = tag_curve(curve)
    tags += [("rTRC", trc), ("gTRC", trc), ("bTRC", trc)]
    if version >= 4:
        a = adapt_to_d50(xy_to_xyz(*white))
        tags.append(("chad", b"sf32" + b"\0" * 4 + b"".join(s15(v) for row in a for v in row)))
    return build_icc(version, "mntr", "RGB ", "XYZ ", tags)


SRGB_PARA = ("para", 3, [2.4, 1 / 1.055, 0.055 / 1.055, 1 / 12.92, 0.04045])
SRGB_PRIMARIES = [(0.64, 0.33), (0.30, 0.60), (0.15, 0.06)]
P3_PRIMARIES = [(0.680, 0.320), (0.265, 0.690), (0.150, 0.060)]
ADOBE_PRIMARIES = [(0.64, 0.33), (0.21, 0.71), (0.15, 0.06)]
PROPHOTO_PRIMARIES = [(0.7347, 0.2653), (0.1596, 0.8404), (0.0366, 0.0001)]
REC2020_PRIMARIES = [(0.708, 0.292), (0.170, 0.797), (0.131, 0.046)]
WIDEGAMUT_PRIMARIES = [(0.7347, 0.2653), (0.1152, 0.8264), (0.1566, 0.0177)]
D50_XY = (0.3457, 0.3585)


def srgb_table(n):
    out = []
    for i in range(n):
        v = i / (n - 1)
        lin = v / 12.92 if v <= 0.04045 else ((v + 0.055) / 1.055) ** 2.4
        out.append(int(round(lin * 65535)))
    return out


def rec709_para():
    # BT.709 OETF inverse as an ICC type-3 curve: Y = ((X + 0.099) / 1.099)^(1/0.45) above 0.081.
    return ("para", 3, [1 / 0.45, 1 / 1.099, 0.099 / 1.099, 1 / 4.5, 0.081])


PROFILES = {
    "srgb-v2": lambda: matrix_trc_icc(2, "sRGB IEC61966-2.1", SRGB_PRIMARIES, D65_XY, ("table", srgb_table(1024))),
    "srgb-v4": lambda: matrix_trc_icc(4, "sRGB", SRGB_PRIMARIES, D65_XY, SRGB_PARA),
    "p3-v4": lambda: matrix_trc_icc(4, "Display P3", P3_PRIMARIES, D65_XY, SRGB_PARA),
    "p3-v2-table": lambda: matrix_trc_icc(2, "Display P3", P3_PRIMARIES, D65_XY, ("table", srgb_table(1024))),
    "adobergb-v2": lambda: matrix_trc_icc(2, "Adobe RGB (1998)", ADOBE_PRIMARIES, D65_XY, ("gamma", 563 / 256)),
    "prophoto-v2": lambda: matrix_trc_icc(2, "ProPhoto RGB", PROPHOTO_PRIMARIES, D50_XY, ("gamma", 1.8)),
    "rec2020-v4": lambda: matrix_trc_icc(4, "Rec. 2020", REC2020_PRIMARIES, D65_XY, rec709_para()),
    "widegamut-v2": lambda: matrix_trc_icc(2, "Wide Gamut RGB", WIDEGAMUT_PRIMARIES, D50_XY, ("gamma", 563 / 256)),
}


def png_tag_icc(gamma, chrm):
    """The ICC profile the PNG specification's gAMA (+ cHRM) describes: a pure power curve."""
    white, primaries = (D65_XY, SRGB_PRIMARIES) if chrm is None else (chrm[0], chrm[1:])
    return matrix_trc_icc(4, "PNG gAMA/cHRM", primaries, white, ("para", 0, [1 / gamma]))


# A CMYK press-like profile: ink fractions to CIELAB (D50) through a smooth subtractive model over a
# wide (P3) linear basis, so solid cyan and green sit outside sRGB. Paper white is L* 100.


def cmyk_model(gain, absorb, black):
    def lab(c, m, y, k):
        rgb = [1.0, 1.0, 1.0]
        for ink, amount in zip(absorb, (c, m, y)):
            t = amount + gain * amount * (1 - amount)
            for ch in range(3):
                rgb[ch] *= 1 - ink[ch] * t
        tk = k + gain * k * (1 - k)
        rgb = [v * (1 - black * tk) for v in rgb]
        return xyz_to_lab(mat_vec(colorants(P3_PRIMARIES, D65_XY), rgb))

    return lab


def xyz_to_lab(xyz):
    def f(t):
        return t ** (1 / 3) if t > (6 / 29) ** 3 else t / (3 * (6 / 29) ** 2) + 4 / 29

    fx, fy, fz = (f(v / w) for v, w in zip(xyz, D50))
    return (116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz))


CMYK_MODELS = {
    "press-a": cmyk_model(0.18, [(0.97, 0.30, 0.05), (0.10, 0.92, 0.25), (0.02, 0.08, 0.93)], 0.96),
    "press-b": cmyk_model(0.26, [(0.94, 0.38, 0.10), (0.14, 0.88, 0.32), (0.04, 0.12, 0.90)], 0.93),
}


def cmyk_icc(model_name, grid=9):
    lab = CMYK_MODELS[model_name]
    clut = bytearray()
    for ci in range(grid):
        for mi in range(grid):
            for yi in range(grid):
                for ki in range(grid):
                    L, a, b = lab(ci / (grid - 1), mi / (grid - 1), yi / (grid - 1), ki / (grid - 1))
                    enc = (L / 100, (a + 128) / 255, (b + 128) / 255)
                    clut += b"".join(struct.pack(">H", max(0, min(65535, int(round(v * 65535))))) for v in enc)
    identity = b"curv" + b"\0" * 8
    b_curves = identity * 3
    a_curves = identity * 4
    clut_block = bytes([grid] * 4 + [0] * 12) + bytes([2, 0, 0, 0]) + bytes(clut)
    head = 32
    off_b = head
    off_clut = off_b + len(b_curves)
    off_a = off_clut + len(pad4(clut_block))
    mab = (
        b"mAB " + b"\0" * 4 + bytes([4, 3, 0, 0])
        + struct.pack(">IIIII", off_b, 0, 0, off_clut, off_a)
        + b_curves + pad4(clut_block) + a_curves
    )
    tags = [
        ("desc", tag_text(4, "Press " + model_name)),
        ("cprt", tag_cprt(4, "No copyright, use freely")),
        ("wtpt", tag_xyz(*D50)),
        ("A2B0", mab),
    ]
    return build_icc(4, "prtr", "CMYK", "Lab ", tags)


# ---------------------------------------------------------------------------
# LittleCMS 2 through ctypes

lcms = ctypes.CDLL("liblcms2.so.2")
lcms.cmsOpenProfileFromMem.restype = ctypes.c_void_p
lcms.cmsOpenProfileFromMem.argtypes = [ctypes.c_char_p, ctypes.c_uint32]
lcms.cmsCreate_sRGBProfile.restype = ctypes.c_void_p
lcms.cmsCreateLab4Profile.restype = ctypes.c_void_p
lcms.cmsCreateLab4Profile.argtypes = [ctypes.c_void_p]
lcms.cmsCreateTransform.restype = ctypes.c_void_p
lcms.cmsCreateTransform.argtypes = [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32]
lcms.cmsDoTransform.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_uint32]
lcms.cmsDeleteTransform.argtypes = [ctypes.c_void_p]
lcms.cmsCloseProfile.argtypes = [ctypes.c_void_p]


def fmt(space, channels):
    return (1 << 22) | (space << 16) | (channels << 3)


TYPE_RGB_DBL = fmt(4, 3)
TYPE_CMYK_DBL = fmt(6, 4)
TYPE_LAB_DBL = fmt(10, 3)
INTENT_RELATIVE = 1
FLAGS = 0x0100 | 0x0040  # NOOPTIMIZE | NOCACHE
LCMS_VERSION = lcms.cmsGetEncodedCMMversion()


def open_profile(icc):
    if icc is None:
        return lcms.cmsCreate_sRGBProfile()
    handle = lcms.cmsOpenProfileFromMem(icc, len(icc))
    if not handle:
        raise RuntimeError("LittleCMS refused a profile")
    return handle


def transform(src, src_type, dst, dst_type, values):
    t = lcms.cmsCreateTransform(src, src_type, dst, dst_type, INTENT_RELATIVE, FLAGS)
    if not t:
        raise RuntimeError("LittleCMS could not build a transform")
    n_in = len(values[0])
    flat_in = (ctypes.c_double * (n_in * len(values)))(*[v for row in values for v in row])
    flat_out = (ctypes.c_double * (3 * len(values)))()
    lcms.cmsDoTransform(t, flat_in, flat_out, len(values))
    lcms.cmsDeleteTransform(t)
    return [list(flat_out[i * 3:i * 3 + 3]) for i in range(len(values))]


P3_ICC = PROFILES["p3-v4"]()


def expected_colours(icc, kind, values):
    """Source values (0..1, CMYK ink 0..1) to the reference P3 values (clipped) and CIELAB D50."""
    src = open_profile(icc)
    p3 = open_profile(P3_ICC)
    lab = lcms.cmsCreateLab4Profile(None)
    if kind == "CMYK":
        p3_values = transform(src, TYPE_CMYK_DBL, p3, TYPE_RGB_DBL, [[v * 100 for v in row] for row in values])
    else:
        p3_values = transform(src, TYPE_RGB_DBL, p3, TYPE_RGB_DBL, values)
    clipped = [[min(1.0, max(0.0, v)) for v in row] for row in p3_values]
    labs = transform(p3, TYPE_RGB_DBL, lab, TYPE_LAB_DBL, clipped)
    unclipped_lab = None
    if kind == "CMYK":
        unclipped_lab = transform(src, TYPE_CMYK_DBL, lab, TYPE_LAB_DBL, [[v * 100 for v in row] for row in values])
    else:
        unclipped_lab = transform(src, TYPE_RGB_DBL, lab, TYPE_LAB_DBL, values)
    for h in (src, p3, lab):
        lcms.cmsCloseProfile(h)
    return clipped, labs, unclipped_lab


# ---------------------------------------------------------------------------
# Palettes and pixels


def rgb_palette(seed):
    rng = random.Random(seed)
    fixed = [
        (0.0, 0.0, 0.0), (0.2, 0.2, 0.2), (0.5, 0.5, 0.5), (1.0, 1.0, 1.0),
        (1.0, 0.0, 0.0), (0.0, 1.0, 0.0), (0.0, 0.0, 1.0),
        (0.0, 1.0, 1.0), (1.0, 0.0, 1.0), (1.0, 1.0, 0.0),
        (1.0, 0.5, 0.0), (0.85, 0.62, 0.5),
    ]
    while len(fixed) < COLS * ROWS:
        c = [rng.random() for _ in range(3)]
        hi = rng.randrange(3)
        c[hi] = max(c[hi], 0.8)
        fixed.append(tuple(c))
    return fixed


def cmyk_palette(seed):
    rng = random.Random(seed)
    fixed = [
        (0, 0, 0, 0), (0, 0, 0, 0.5), (0, 0, 0, 1), (0.6, 0.5, 0.5, 1),
        (1, 0, 0, 0), (0, 1, 0, 0), (0, 0, 1, 0),
        (0, 1, 1, 0), (1, 0, 1, 0), (1, 1, 0, 0),
        (0.1, 0.35, 0.4, 0), (0.5, 0, 0.2, 0),
    ]
    while len(fixed) < COLS * ROWS:
        fixed.append(tuple(rng.random() * (0.6 if i == 3 else 1.0) for i in range(4)))
    return fixed


def patch_rects(width, height):
    pw, ph = width // COLS, height // ROWS
    return [(c * pw, r * ph, pw, ph) for r in range(ROWS) for c in range(COLS)]


def raster(width, height, colours, maxval, alpha_skip=None):
    """Rows of channel values; patch i gets colours[i] quantized to maxval."""
    rects = patch_rects(width, height)
    channels = len(colours[0]) + (1 if alpha_skip is not None else 0)
    rows = [[0] * (width * channels) for _ in range(height)]
    for i, (x0, y0, w, h) in enumerate(rects):
        q = [int(round(v * maxval)) for v in colours[i]]
        if alpha_skip is not None:
            q = [0] * len(q) + [0] if i == alpha_skip else q + [maxval]
        for y in range(y0, y0 + h):
            row = rows[y]
            for x in range(x0, x0 + w):
                row[x * channels:(x + 1) * channels] = q
    return rows


# ---------------------------------------------------------------------------
# Encoders


def png_chunk(kind, data):
    return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)


def write_png(rows, width, height, depth, channels, icc=None, gama=None, chrm=None):
    color_type = {3: 2, 4: 6}[channels]
    out = b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, depth, color_type, 0, 0, 0))
    if gama is not None:
        out += png_chunk(b"gAMA", struct.pack(">I", int(round(gama * 100000))))
    if chrm is not None:
        out += png_chunk(b"cHRM", b"".join(struct.pack(">I", int(round(v * 100000))) for xy in chrm for v in xy))
    if icc is not None:
        out += png_chunk(b"iCCP", b"profile\0\0" + zlib.compress(icc, 9))
    raw = bytearray()
    fmt_ = ">" + ("H" if depth == 16 else "B") * (width * channels)
    for row in rows:
        raw += b"\0" + struct.pack(fmt_, *row)
    out += png_chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + png_chunk(b"IEND", b"")
    return out


def pil_image(rows, width, height, mode):
    flat = bytes(v for row in rows for v in row)
    return Image.frombytes(mode, (width, height), flat)


def save_pil(image, fmt_, **kw):
    buf = io.BytesIO()
    image.save(buf, fmt_, **kw)
    return buf.getvalue()


def decode_patches(data, kind, width, height, encoding):
    """Mean decoded value of each patch's central half, 0..1, as a decoder reads the file."""
    if encoding == "heic":
        heif = pillow_heif.open_heif(io.BytesIO(data), convert_hdr_to_8bit=True)
        image = Image.frombytes("RGB", heif.size, bytes(heif.data), "raw", "RGB", heif.stride)
    else:
        image = Image.open(io.BytesIO(data))
        image.load()
    mode = "CMYK" if kind == "CMYK" else "RGB"
    if image.mode != mode:
        if image.mode == "RGBA" and mode == "RGB":
            image = image.convert("RGB")
        else:
            raise RuntimeError("decoded as " + image.mode)
    assert image.size == (width, height)
    px = image.load()
    out = []
    for x0, y0, w, h in patch_rects(width, height):
        sums = [0.0] * len(mode)
        n = 0
        for y in range(y0 + h // 4, y0 + h - h // 4):
            for x in range(x0 + w // 4, x0 + w - w // 4):
                p = px[x, y]
                for i in range(len(mode)):
                    sums[i] += p[i]
                n += 1
        out.append([s / n / 255 for s in sums])
    return out


# ---------------------------------------------------------------------------
# Fixture list

MAIN = [
    # Plain sRGB: exports must stay byte-identical to main.
    dict(file="srgb-untagged.jpg", enc="jpeg", profile=None, parity=True),
    dict(file="srgb-icc.jpg", enc="jpeg", profile="srgb-v2", parity=True),
    dict(file="srgb-untagged.png", enc="png8", profile=None, parity=True),
    dict(file="srgb-icc.webp", enc="webp", profile="srgb-v4", parity=True),
    dict(file="heic-nclx-srgb.heic", enc="heic", nclx=(1, 13, 6), parity=True),
    # Wide gamut and other encodings.
    dict(file="p3.jpg", enc="jpeg", profile="p3-v4"),
    dict(file="p3.png", enc="png8", profile="p3-v4"),
    dict(file="p3.webp", enc="webp", profile="p3-v4"),
    dict(file="p3-alpha.png", enc="png8a", profile="p3-v4"),
    dict(file="p3-large.jpg", enc="jpeg", profile="p3-v4", size=(3000, 2000)),
    dict(file="adobergb.jpg", enc="jpeg", profile="adobergb-v2"),
    dict(file="adobergb.png", enc="png8", profile="adobergb-v2"),
    dict(file="prophoto.jpg", enc="jpeg", profile="prophoto-v2"),
    dict(file="prophoto-16.png", enc="png16", profile="prophoto-v2"),
    dict(file="rec2020-16.png", enc="png16", profile="rec2020-v4"),
    dict(file="gama-chrm-16.png", enc="png16", gama=1 / 2.2, chrm=[D65_XY] + ADOBE_PRIMARIES),
    dict(file="gama-18.png", enc="png8", gama=1 / 1.8),
    dict(file="cmyk.jpg", enc="cmyk", cmyk="press-a"),
    dict(file="heic-nclx-p3.heic", enc="heic", nclx=(12, 13, 6)),
    dict(file="heic-icc-p3.heic", enc="heic", profile="p3-v4"),
]

HOLDOUT = [
    dict(file="srgb-holdout.png", enc="png8", profile="srgb-v4", parity=True),
    dict(file="p3-v2-table.jpg", enc="jpeg", profile="p3-v2-table"),
    dict(file="widegamut.png", enc="png8", profile="widegamut-v2"),
    dict(file="prophoto.webp", enc="webp", profile="prophoto-v2"),
    dict(file="cmyk-b.jpg", enc="cmyk", cmyk="press-b"),
    dict(file="heic-icc-adobergb.heic", enc="heic", profile="adobergb-v2"),
    dict(file="gama-chrm-p3.png", enc="png8", gama=1 / 2.4, chrm=[D65_XY] + P3_PRIMARIES),
]


def build(spec, seed, out_dir):
    width, height = spec.get("size", (COLS * PATCH, ROWS * PATCH))
    enc = spec["enc"]
    kind = "CMYK" if enc == "cmyk" else "RGB"
    colours = cmyk_palette(seed) if kind == "CMYK" else rgb_palette(seed)
    icc = PROFILES[spec["profile"]]() if spec.get("profile") else None
    skip = None
    if enc == "png16":
        rows = raster(width, height, colours, 65535)
        data = write_png(rows, width, height, 16, 3, icc=icc, gama=spec.get("gama"), chrm=spec.get("chrm"))
    elif enc in ("png8", "png8a"):
        skip = COLS * ROWS - 1 if enc == "png8a" else None
        rows = raster(width, height, colours, 255, alpha_skip=skip)
        data = write_png(rows, width, height, 8, 4 if skip is not None else 3, icc=icc, gama=spec.get("gama"), chrm=spec.get("chrm"))
    elif enc == "jpeg":
        image = pil_image(raster(width, height, colours, 255), width, height, "RGB")
        data = save_pil(image, "JPEG", quality=100, subsampling=0, **({"icc_profile": icc} if icc else {}))
    elif enc == "webp":
        image = pil_image(raster(width, height, colours, 255), width, height, "RGB")
        data = save_pil(image, "WEBP", lossless=True, exact=True, **({"icc_profile": icc} if icc else {}))
    elif enc == "cmyk":
        icc = cmyk_icc(spec["cmyk"])
        image = pil_image(raster(width, height, colours, 255), width, height, "CMYK")
        data = save_pil(image, "JPEG", quality=100, subsampling=0, icc_profile=icc)
    elif enc == "heic":
        image = pil_image(raster(width, height, colours, 255), width, height, "RGB")
        kw = dict(quality=100, chroma=444)
        if "nclx" in spec:
            p, t, m = spec["nclx"]
            kw.update(color_primaries=p, transfer_characteristics=t, matrix_coefficients=m, full_range_flag=1)
        if icc is not None:
            kw["icc_profile"] = icc
        data = save_pil(image, "HEIF", **kw)
    else:
        raise ValueError(enc)

    # What a decoder reads, then the reference conversion.
    if enc == "png16" or enc in ("png8", "png8a"):
        maxval = 65535 if enc == "png16" else 255
        source = [[int(round(v * maxval)) / maxval for v in c] for c in colours]
    else:
        source = decode_patches(data, kind, width, height, enc)
    ref_icc = icc
    if spec.get("gama") is not None and icc is None:
        chrm = spec.get("chrm")
        ref_icc = png_tag_icc(spec["gama"], None if chrm is None else chrm)
    if "nclx" in spec and icc is None:
        ref_icc = PROFILES["p3-v4"]() if spec["nclx"][0] == 12 else None
    p3, labs, true_labs = expected_colours(ref_icc, kind, source)

    with open(os.path.join(out_dir, spec["file"]), "wb") as f:
        f.write(data)
    if icc is not None:
        with open(os.path.join(out_dir, spec["file"] + ".icc"), "wb") as f:
            f.write(icc)
    patches = []
    for i, rect in enumerate(patch_rects(width, height)):
        entry = dict(index=i, rect=list(rect), source=[round(v, 6) for v in source[i]],
                     p3=[round(v, 6) for v in p3[i]], lab=[round(v, 4) for v in labs[i]],
                     sourceLab=[round(v, 4) for v in true_labs[i]])
        if i == skip:
            entry["skip"] = "transparent"
        patches.append(entry)
    described = {k: v for k, v in spec.items() if k not in ("file",)}
    return dict(file=spec["file"], width=width, height=height, kind=kind, parity=spec.get("parity", False),
                encoding=described, patches=patches)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--set", choices=["main", "holdout", "all"], default="all")
    args = parser.parse_args()
    sets = {"main": [("true-color", MAIN, 19)], "holdout": [("true-color-holdout", HOLDOUT, 29)]}
    chosen = sets["main"] + sets["holdout"] if args.set == "all" else sets[args.set]
    for folder, specs, seed in chosen:
        out_dir = os.path.join(HERE, "fixtures", folder)
        os.makedirs(out_dir, exist_ok=True)
        fixtures = [build(spec, seed + i, out_dir) for i, spec in enumerate(specs)]
        manifest = dict(
            reference="LittleCMS %d via ctypes; relative colorimetric to Display P3, clipped, then CIELAB D50" % LCMS_VERSION,
            grid=[COLS, ROWS],
            fixtures=fixtures,
        )
        with open(os.path.join(out_dir, "manifest.json"), "w") as f:
            json.dump(manifest, f, indent=1)
            f.write("\n")
        print(folder, len(fixtures), "fixtures")


if __name__ == "__main__":
    main()

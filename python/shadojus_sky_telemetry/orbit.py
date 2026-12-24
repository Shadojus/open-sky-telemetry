"""Keplerian + J2 secular-perturbation orbit propagator.

Ported faithfully from open-sky-telemetry src/orbit.mjs.
Python 3.9 stdlib only.
"""

from datetime import datetime, timezone, timedelta
import math
import re
import unicodedata
from typing import Any, Dict, List, Optional, Union

from .ephemeris import (
    AU_KM,
    DEG,
    RAD,
    gmst_deg,
    norm180,
    norm360,
    solar_coordinates,
    to_millis,
)

MU_KM3_S2 = 398600.8  # WGS-72
RE_KM = 6378.135  # WGS-72 equatorial radius
J2 = 0.001082616
WGS84_A = 6378.137
WGS84_F = 1.0 / 298.257223563
KE = 60.0 / math.sqrt((RE_KM**3) / MU_KM3_S2)
TWO_PI = 2.0 * math.pi
MIN_PER_DAY = 1440.0

_EPOCH_UTC = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _round(x: Optional[float], d: int = 3) -> Optional[float]:
    if x is None:
        return None
    factor = 10**d
    return math.floor(x * factor + 0.5) / factor


def _iso_sec(ms: Optional[float]) -> Optional[str]:
    if ms is None:
        return None
    sec = int(math.floor(ms / 1000.0 + 0.5))
    dt = _EPOCH_UTC + timedelta(seconds=sec)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _to_iso_ms(ms: float) -> str:
    ms_int = int(math.floor(ms))
    dt = _EPOCH_UTC + timedelta(milliseconds=ms_int)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def decode_catalog_number(field: str) -> int:
    """Decode a TLE catalogue number field (supports Alpha-5, e.g. 'A0001' = 100001)."""
    s = str(field).strip()
    if re.match(r"^\d+$", s):
        return int(s)
    m = re.match(r"^([A-HJ-NP-Z])(\d{4})$", s)
    if not m:
        raise ValueError(f"invalid catalogue number: {field}")
    letters = "ABCDEFGHJKLMNPQRSTUVWXYZ"  # I and O skipped
    return (10 + letters.index(m.group(1))) * 10000 + int(m.group(2))


def tle_checksum(line: str) -> int:
    s = 0
    for ch in line[:68]:
        if "0" <= ch <= "9":
            s += int(ch)
        elif ch == "-":
            s += 1
    return s % 10


def _parse_exp_field(f: str) -> float:
    s = f.strip()
    if not s or re.match(r"^[+-]?0+[+-]?0*$", s):
        return 0.0
    m = re.match(r"^([+-]?)(\d+)([+-]\d)$", s)
    if not m:
        try:
            return float(s)
        except Exception:
            return 0.0
    return float(f"{m.group(1)}0.{m.group(2)}e{m.group(3)}")


def parse_tle(line1: str, line2: str, name: Optional[str] = None) -> Dict[str, Any]:
    """Parse a two-line element set (optionally with a title line)."""
    if not isinstance(line1, str) or not isinstance(line2, str):
        raise TypeError("TLE lines must be strings")
    l1 = line1.rstrip("\r\n")
    l2 = line2.rstrip("\r\n")
    if len(l1) < 68 or len(l2) < 68 or l1[0] != "1" or l2[0] != "2":
        raise ValueError("not a valid TLE line pair")
    if len(l1) >= 69 and int(l1[68]) != tle_checksum(l1):
        raise ValueError("TLE line 1 checksum mismatch")
    if len(l2) >= 69 and int(l2[68]) != tle_checksum(l2):
        raise ValueError("TLE line 2 checksum mismatch")
    norad_id = decode_catalog_number(l1[2:7])
    if decode_catalog_number(l2[2:7]) != norad_id:
        raise ValueError("TLE catalogue numbers differ between lines")
    yy = int(l1[18:20])
    doy = float(l1[20:32])
    year = 2000 + yy if yy < 57 else 1900 + yy
    epoch_year_start = datetime(year, 1, 1, tzinfo=timezone.utc)
    epoch_year_ms = (epoch_year_start - _EPOCH_UTC).total_seconds() * 1000.0
    epoch_ms = epoch_year_ms + (doy - 1.0) * 86400000.0
    intl = l1[9:17].strip()
    id_year = ("20" if int(intl[:2]) < 57 else "19") + intl[:2] if intl else ""
    return normalize_elements(
        {
            "OBJECT_NAME": (name if name is not None else f"NORAD {norad_id}").strip(),
            "OBJECT_ID": f"{id_year}-{intl[2:]}" if intl else None,
            "NORAD_CAT_ID": norad_id,
            "EPOCH": _to_iso_ms(epoch_ms),
            "MEAN_MOTION_DOT": float(l1[33:43]),
            "MEAN_MOTION_DDOT": _parse_exp_field(l1[44:52]),
            "BSTAR": _parse_exp_field(l1[53:61]),
            "INCLINATION": float(l2[8:16]),
            "RA_OF_ASC_NODE": float(l2[17:25]),
            "ECCENTRICITY": float(f"0.{l2[26:33].strip()}"),
            "ARG_OF_PERICENTER": float(l2[34:42]),
            "MEAN_ANOMALY": float(l2[43:51]),
            "MEAN_MOTION": float(l2[52:63]),
        }
    )


def parse_tle_text(text: str) -> List[Dict[str, Any]]:
    """Parse a block of 2-line or 3-line TLE text into element objects."""
    lines = [line.rstrip() for line in str(text).splitlines() if line.strip()]
    out = []
    i = 0
    while i < len(lines):
        if i + 1 < len(lines) and lines[i].startswith("1") and lines[i + 1].startswith("2") and len(lines[i]) >= 68:
            prev = lines[i - 1] if (i > 0 and not lines[i - 1].startswith("1") and not lines[i - 1].startswith("2")) else None
            title = re.sub(r"^0 ", "", prev) if prev is not None else None
            out.append(parse_tle(lines[i], lines[i + 1], title))
            i += 2
        else:
            i += 1
    return out


def _parse_epoch(e: Any) -> float:
    if isinstance(e, (int, float)):
        return float(e)
    s = str(e).strip()
    if not re.search(r"[zZ]|[+-]\d\d:?\d\d$", s):
        s += "Z"
    return to_millis(s)


def _clean_text(v: Any, limit: int) -> str:
    """Drop control/format characters and cap the length: upstream text may reach terminals and logs."""
    return "".join(c for c in str(v) if unicodedata.category(c) not in ("Cc", "Cf", "Zl", "Zp")).strip()[:limit]


def normalize_elements(omm: Dict[str, Any]) -> Dict[str, Any]:
    """Normalise a GP/OMM JSON record into internal elements with precomputed secular rates."""
    if not isinstance(omm, dict):
        raise TypeError("element record must be an object")

    def num(k: str) -> float:
        v = float(omm[k])
        if not math.isfinite(v):
            raise ValueError(f"{k} must be a finite number")
        return v

    epoch_ms = _parse_epoch(omm["EPOCH"])
    if not math.isfinite(epoch_ms):
        raise ValueError("EPOCH is not a valid timestamp")
    n0 = num("MEAN_MOTION")
    e0 = num("ECCENTRICITY")
    i0 = num("INCLINATION")
    if n0 <= 0 or n0 > 20:
        raise ValueError("MEAN_MOTION out of range (rev/day)")
    if e0 < 0 or e0 >= 1:
        raise ValueError("ECCENTRICITY must be in [0, 1)")
    if i0 < 0 or i0 > 180:
        raise ValueError("INCLINATION must be in [0, 180]")
    norad_id = int(omm["NORAD_CAT_ID"])
    if norad_id <= 0:
        raise ValueError("NORAD_CAT_ID must be a positive integer")

    n_kozai = (n0 * TWO_PI) / MIN_PER_DAY  # rad/min
    cosi = math.cos(i0 * RAD)
    k2 = 0.5 * J2
    beta0 = math.sqrt(1.0 - e0 * e0)
    a1 = (KE / n_kozai) ** (2.0 / 3.0)
    d1 = (1.5 * k2 * (3.0 * cosi * cosi - 1.0)) / (beta0**3)
    del1 = d1 / (a1 * a1)
    a0 = a1 * (1.0 - del1 / 3.0 - del1 * del1 - (134.0 / 81.0) * del1**3)
    del0 = d1 / (a0 * a0)
    n_mean = n_kozai / (1.0 + del0)  # rad/min
    a_mean_km = (a0 / (1.0 - del0)) * RE_KM

    p = a_mean_km * (1.0 - e0 * e0)
    f = (RE_KM / p) ** 2 * J2
    raan_dot = -1.5 * n_mean * f * cosi  # rad/min
    argp_dot = 0.75 * n_mean * f * (5.0 * cosi * cosi - 1.0)
    m_dot = n_mean * (1.0 + 0.75 * f * beta0 * (3.0 * cosi * cosi - 1.0))

    name = _clean_text(omm.get("OBJECT_NAME") or f"NORAD {norad_id}", 64)
    return {
        "noradId": norad_id,
        "name": name,
        "intlDesignator": _clean_text(omm["OBJECT_ID"], 16) if omm.get("OBJECT_ID") else None,
        "epochMs": epoch_ms,
        "epoch": _to_iso_ms(epoch_ms),
        "meanMotionRevPerDay": n0,
        "eccentricity": e0,
        "inclinationDeg": i0,
        "raanDeg": num("RA_OF_ASC_NODE"),
        "argPerigeeDeg": num("ARG_OF_PERICENTER"),
        "meanAnomalyDeg": num("MEAN_ANOMALY"),
        "bstar": float(omm.get("BSTAR") or 0.0),
        "meanMotionDot": float(omm.get("MEAN_MOTION_DOT") or 0.0),
        "semiMajorAxisKm": a_mean_km,
        "periodMin": TWO_PI / n_mean,
        "perigeeKm": a_mean_km * (1.0 - e0) - RE_KM,
        "apogeeKm": a_mean_km * (1.0 + e0) - RE_KM,
        "_rates": {
            "nMean": n_mean,
            "mDot": m_dot,
            "raanDot": raan_dot,
            "argpDot": argp_dot,
        },
    }


def to_elements(src: Any) -> Dict[str, Any]:
    """Accept internal elements, an OMM record, or dict with line1, line2, name."""
    if isinstance(src, dict) and "_rates" in src:
        return src
    if isinstance(src, dict) and "line1" in src and isinstance(src["line1"], str):
        return parse_tle(src["line1"], src.get("line2", ""), src.get("name"))
    return normalize_elements(src)


def classify_orbit(el: Dict[str, Any]) -> str:
    p = el["periodMin"]
    if p >= 1400 and p <= 1480 and el["eccentricity"] < 0.05:
        return "GEO"
    if el["eccentricity"] >= 0.25:
        return "HEO"
    if p < 128:
        return "LEO"
    return "MEO"


def _solve_kepler(m: float, e: float) -> float:
    e_anom = m if e < 0.8 else math.pi
    for _ in range(30):
        d = (e_anom - e * math.sin(e_anom) - m) / (1.0 - e * math.cos(e_anom))
        e_anom -= d
        if abs(d) < 1e-12:
            break
    return e_anom


def propagate_eci(src: Any, timestamp: Any) -> Dict[str, Any]:
    """ECI (TEME-like) position/velocity in km, km/s."""
    el = to_elements(src)
    ms = to_millis(timestamp)
    t_min = (ms - el["epochMs"]) / 60000.0
    t_day = t_min / MIN_PER_DAY
    r = el["_rates"]
    m_dot, raan_dot, argp_dot, n_mean = r["mDot"], r["raanDot"], r["argpDot"], r["nMean"]
    e = el["eccentricity"]
    n_rev_day = el["meanMotionRevPerDay"] + 2.0 * el["meanMotionDot"] * t_day
    if n_rev_day <= 0 or n_rev_day > 20:
        raise ValueError("propagation diverged (element set too old)")
    a = el["semiMajorAxisKm"] * (el["meanMotionRevPerDay"] / n_rev_day) ** (2.0 / 3.0)
    m = el["meanAnomalyDeg"] * RAD + m_dot * t_min + TWO_PI * el["meanMotionDot"] * t_day * t_day
    raan = el["raanDeg"] * RAD + raan_dot * t_min
    argp = el["argPerigeeDeg"] * RAD + argp_dot * t_min
    inc = el["inclinationDeg"] * RAD
    e_anom = _solve_kepler(((m % TWO_PI) + TWO_PI) % TWO_PI, e)
    cos_e, sin_e = math.cos(e_anom), math.sin(e_anom)
    sqrt1e2 = math.sqrt(1.0 - e * e)
    xp = a * (cos_e - e)
    yp = a * sqrt1e2 * sin_e
    r_val = a * (1.0 - e * cos_e)
    n_rad_s = (n_mean / 60.0) * ((el["semiMajorAxisKm"] / a) ** 1.5 if a > 0 else 1.0)
    vxp = (-a * n_rad_s * sin_e * a) / r_val
    vyp = (a * n_rad_s * sqrt1e2 * cos_e * a) / r_val
    c_o, s_o = math.cos(raan), math.sin(raan)
    cw, sw = math.cos(argp), math.sin(argp)
    ci, si = math.cos(inc), math.sin(inc)
    r11 = c_o * cw - s_o * sw * ci
    r12 = -c_o * sw - s_o * cw * ci
    r21 = s_o * cw + c_o * sw * ci
    r22 = -s_o * sw + c_o * cw * ci
    r31 = sw * si
    r32 = cw * si
    return {
        "elements": el,
        "ms": ms,
        "position": {
            "x": r11 * xp + r12 * yp,
            "y": r21 * xp + r22 * yp,
            "z": r31 * xp + r32 * yp,
        },
        "velocity": {
            "x": r11 * vxp + r12 * vyp,
            "y": r21 * vxp + r22 * vyp,
            "z": r31 * vxp + r32 * vyp,
        },
    }


def eci_to_ecef(p: Dict[str, float], ms: float) -> Dict[str, float]:
    """ECI -> ECEF by rotating through GMST."""
    g = gmst_deg(ms) * RAD
    c, s = math.cos(g), math.sin(g)
    return {"x": c * p["x"] + s * p["y"], "y": -s * p["x"] + c * p["y"], "z": p["z"]}


def ecef_to_geodetic(p: Dict[str, float]) -> Dict[str, float]:
    """ECEF (km) -> WGS-84 geodetic (deg, km)."""
    x, y, z = p["x"], p["y"], p["z"]
    a = WGS84_A
    f = WGS84_F
    e2 = f * (2.0 - f)
    lng = math.atan2(y, x)
    p_dist = math.hypot(x, y)
    lat = math.atan2(z, p_dist * (1.0 - e2))
    h = 0.0
    for _ in range(8):
        sl = math.sin(lat)
        n = a / math.sqrt(1.0 - e2 * sl * sl)
        h = p_dist / math.cos(lat) - n
        if abs(lat) > 1.5:
            h = z / sl - n * (1.0 - e2)
        lat = math.atan2(z, p_dist * (1.0 - (e2 * n) / (n + h)))
    return {"lat": lat * DEG, "lng": norm180(lng * DEG), "altitudeKm": h}


def geodetic_to_ecef(lat: float, lng: float, height_m: float = 0.0) -> Dict[str, float]:
    """WGS-84 geodetic (deg, metres) -> ECEF km."""
    a = WGS84_A
    f = WGS84_F
    e2 = f * (2.0 - f)
    sl, cl = math.sin(lat * RAD), math.cos(lat * RAD)
    n = a / math.sqrt(1.0 - e2 * sl * sl)
    h = height_m / 1000.0
    return {
        "x": (n + h) * cl * math.cos(lng * RAD),
        "y": (n + h) * cl * math.sin(lng * RAD),
        "z": (n * (1.0 - e2) + h) * sl,
    }


def sun_eci(ms: float) -> Dict[str, float]:
    """Sun direction in ECI (km)."""
    s = solar_coordinates(ms)
    r = s["distanceAu"] * AU_KM
    ra = s["rightAscensionDeg"] * RAD
    dec = s["declinationDeg"] * RAD
    return {
        "x": r * math.cos(dec) * math.cos(ra),
        "y": r * math.cos(dec) * math.sin(ra),
        "z": r * math.sin(dec),
    }


def is_sunlit(pos_eci: Dict[str, float], ms: float) -> bool:
    """True when the satellite is outside Earth's cylindrical shadow."""
    s = sun_eci(ms)
    sn = math.hypot(s["x"], s["y"], s["z"])
    ux, uy, uz = s["x"] / sn, s["y"] / sn, s["z"] / sn
    d = pos_eci["x"] * ux + pos_eci["y"] * uy + pos_eci["z"] * uz
    if d >= 0:
        return True
    px = pos_eci["x"] - d * ux
    py = pos_eci["y"] - d * uy
    pz = pos_eci["z"] - d * uz
    return math.hypot(px, py, pz) > WGS84_A


def satellite_position(src: Any, timestamp: Any) -> Dict[str, Any]:
    """Sub-satellite point, altitude and inertial speed."""
    st = propagate_eci(src, timestamp)
    ecef = eci_to_ecef(st["position"], st["ms"])
    g = ecef_to_geodetic(ecef)
    v = st["velocity"]
    return {
        "noradId": st["elements"]["noradId"],
        "name": st["elements"]["name"],
        "timestamp": _to_iso_ms(st["ms"]),
        "lat": _round(g["lat"], 4),
        "lng": _round(g["lng"], 4),
        "altitudeKm": _round(g["altitudeKm"], 3),
        "velocityKms": _round(math.hypot(v["x"], v["y"], v["z"]), 4),
        "sunlit": is_sunlit(st["position"], st["ms"]),
        "epochAgeDays": _round((st["ms"] - st["elements"]["epochMs"]) / 86400000.0, 3),
        "eci": {
            "x": _round(st["position"]["x"], 3),
            "y": _round(st["position"]["y"], 3),
            "z": _round(st["position"]["z"], 3),
        },
    }


def _check_observer(lat: float, lng: float) -> None:
    if not isinstance(lat, (int, float)) or not math.isfinite(lat) or lat < -90 or lat > 90:
        raise ValueError("lat must be a number in [-90, 90]")
    if not isinstance(lng, (int, float)) or not math.isfinite(lng) or lng < -180 or lng > 180:
        raise ValueError("lng must be a number in [-180, 180]")


def _topocentric(
    pos_eci: Dict[str, float], ms: float, lat: float, lng: float, height_m: float
) -> Dict[str, float]:
    sat = eci_to_ecef(pos_eci, ms)
    obs = geodetic_to_ecef(lat, lng, height_m)
    dx = sat["x"] - obs["x"]
    dy = sat["y"] - obs["y"]
    dz = sat["z"] - obs["z"]
    sl, cl = math.sin(lat * RAD), math.cos(lat * RAD)
    so, co = math.sin(lng * RAD), math.cos(lng * RAD)
    east = -so * dx + co * dy
    north = -sl * co * dx - sl * so * dy + cl * dz
    up = cl * co * dx + cl * so * dy + sl * dz
    r_val = math.hypot(dx, dy, dz)
    return {
        "azimuthDeg": norm360(math.atan2(east, north) * DEG),
        "elevationDeg": math.asin(up / r_val) * DEG,
        "rangeKm": r_val,
    }


def look_angles(
    src: Any, lat: float, lng: float, timestamp: Any, *, height_m: float = 0.0
) -> Dict[str, Any]:
    """Observer look angles + sub-satellite state."""
    _check_observer(lat, lng)
    st = propagate_eci(src, timestamp)
    t = _topocentric(st["position"], st["ms"], lat, lng, height_m)
    g = ecef_to_geodetic(eci_to_ecef(st["position"], st["ms"]))
    v = st["velocity"]
    return {
        "noradId": st["elements"]["noradId"],
        "name": st["elements"]["name"],
        "timestamp": _to_iso_ms(st["ms"]),
        "azimuthDeg": _round(t["azimuthDeg"], 3),
        "elevationDeg": _round(t["elevationDeg"], 3),
        "rangeKm": _round(t["rangeKm"], 3),
        "sunlit": is_sunlit(st["position"], st["ms"]),
        "lat": _round(g["lat"], 4),
        "lng": _round(g["lng"], 4),
        "altitudeKm": _round(g["altitudeKm"], 3),
        "velocityKms": _round(math.hypot(v["x"], v["y"], v["z"]), 4),
    }


def _elevation_at(
    el: Dict[str, Any], ms: float, lat: float, lng: float, height_m: float
) -> float:
    return _topocentric(propagate_eci(el, ms)["position"], ms, lat, lng, height_m)[
        "elevationDeg"
    ]


def _sun_altitude(lat: float, lng: float, ms: float) -> float:
    s = solar_coordinates(ms)
    h = (gmst_deg(ms) + lng - s["rightAscensionDeg"]) * RAD
    d = s["declinationDeg"] * RAD
    p = lat * RAD
    return math.asin(math.sin(p) * math.sin(d) + math.cos(p) * math.cos(d) * math.cos(h)) * DEG


def ground_track(
    src: Any,
    *,
    start: Any = None,
    minutes: Optional[float] = None,
    step_sec: float = 60.0,
) -> List[Dict[str, Any]]:
    """Ground track samples."""
    el = to_elements(src)
    t0 = to_millis(start)
    span = minutes if minutes is not None else min(1440.0, el["periodMin"])
    pts: List[Dict[str, Any]] = []
    t = 0.0
    while t <= span * 60.0:
        p = satellite_position(el, t0 + t * 1000.0)
        pts.append(
            {
                "timestamp": p["timestamp"],
                "lat": p["lat"],
                "lng": p["lng"],
                "altitudeKm": p["altitudeKm"],
                "sunlit": p["sunlit"],
            }
        )
        t += step_sec
    return pts


def next_passes(
    src: Any,
    lat: float,
    lng: float,
    *,
    hours: float = 24.0,
    start: Any = None,
    min_elevation_deg: float = 10.0,
    height_m: float = 0.0,
    step_sec: Optional[float] = None,
) -> List[Dict[str, Any]]:
    """Predict passes over an observer within hours from start."""
    _check_observer(lat, lng)
    if not (0 < hours <= 240):
        raise ValueError("hours must be in (0, 240]")
    el = to_elements(src)
    t0 = to_millis(start)
    t_end = t0 + hours * 3600000.0
    step = (
        step_sec
        if step_sec is not None
        else max(10.0, min(120.0, el["periodMin"] * 60.0 / 60.0))
    ) * 1000.0
    f = lambda ms: _elevation_at(el, ms, lat, lng, height_m)

    def refine(a: float, b: float, fa: float) -> float:
        va = fa
        while b - a > 1000.0:
            m = (a + b) / 2.0
            vm = f(m)
            if (va > 0) == (vm > 0):
                a, va = m, vm
            else:
                b = m
        return (a + b) / 2.0

    passes: List[Dict[str, Any]] = []
    prev_t = t0
    prev_v = f(t0)
    if prev_v > 0 and classify_orbit(el) == "GEO":
        la = look_angles(el, lat, lng, t0, height_m=height_m)
        if la["elevationDeg"] < min_elevation_deg:
            return []
        return [
            {
                "noradId": el["noradId"],
                "name": el["name"],
                "continuous": True,
                "aos": _iso_sec(t0),
                "tca": _iso_sec(t0),
                "los": _iso_sec(t_end),
                "durationSec": int(math.floor(hours * 3600 + 0.5)),
                "maxElevationDeg": la["elevationDeg"],
                "aosAzimuthDeg": la["azimuthDeg"],
                "tcaAzimuthDeg": la["azimuthDeg"],
                "losAzimuthDeg": la["azimuthDeg"],
                "tcaRangeKm": la["rangeKm"],
                "sunlit": la["sunlit"],
                "visible": False,
            }
        ]

    aos: Optional[float] = t0 if prev_v > 0 else None
    t = t0 + step
    gr = (math.sqrt(5.0) - 1.0) / 2.0
    while t <= t_end + step and len(passes) < 200:
        tt = min(t, t_end)
        v = f(tt)
        if prev_v <= 0 and v > 0:
            aos = refine(prev_t, tt, prev_v)
        if aos is not None and ((prev_v > 0 and v <= 0) or tt >= t_end):
            los = refine(prev_t, tt, prev_v) if (prev_v > 0 and v <= 0) else tt
            a = aos
            b = los
            c = b - gr * (b - a)
            d = a + gr * (b - a)
            fc = f(c)
            fd = f(d)
            while b - a > 1000.0:
                if fc > fd:
                    b, d, fd = d, c, fc
                    c = b - gr * (b - a)
                    fc = f(c)
                else:
                    a, c, fc = c, d, fd
                    d = a + gr * (b - a)
                    fd = f(d)
            tca = (a + b) / 2.0
            at = look_angles(el, lat, lng, aos, height_m=height_m)
            ac = look_angles(el, lat, lng, tca, height_m=height_m)
            al = look_angles(el, lat, lng, los, height_m=height_m)
            if ac["elevationDeg"] >= min_elevation_deg:
                passes.append(
                    {
                        "noradId": el["noradId"],
                        "name": el["name"],
                        "aos": _iso_sec(aos),
                        "tca": _iso_sec(tca),
                        "los": _iso_sec(los),
                        "durationSec": int(math.floor((los - aos) / 1000.0 + 0.5)),
                        "maxElevationDeg": ac["elevationDeg"],
                        "aosAzimuthDeg": at["azimuthDeg"],
                        "tcaAzimuthDeg": ac["azimuthDeg"],
                        "losAzimuthDeg": al["azimuthDeg"],
                        "tcaRangeKm": ac["rangeKm"],
                        "sunlit": ac["sunlit"],
                        "visible": ac["sunlit"] and _sun_altitude(lat, lng, tca) < -6.0,
                    }
                )
            aos = None
        prev_t = tt
        prev_v = v
        if tt >= t_end:
            break
        t += step
    return passes

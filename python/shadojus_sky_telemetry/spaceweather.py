"""Space weather helpers: NOAA SWPC Kp parsing, NOAA G-scale, geomagnetic
latitude (centred dipole) and a Kp-driven aurora oval / visibility model.

Ported faithfully from open-sky-telemetry src/spaceweather.mjs.
Python 3.9 stdlib only.
"""

from datetime import datetime, timezone, timedelta
import math
import re
from typing import Any, Dict, List, Optional, Tuple, Union

RAD = math.pi / 180.0
DEG = 180.0 / math.pi

GEOMAG_POLE = {"lat": 80.8, "lng": -72.8}

_EPOCH_UTC = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _round(x: Optional[float], d: int = 3) -> Optional[float]:
    if x is None:
        return None
    factor = 10**d
    return math.floor(x * factor + 0.5) / factor


def _parse_iso_to_sec_iso(t: str) -> Optional[str]:
    s = str(t).strip().replace(" ", "T")
    s = re.sub(r"\.\d+(?=(?:[zZ]|[+-]\d\d:?\d\d)?$)", "", s)
    if not re.search(r"[zZ]|[+-]\d\d:?\d\d$", s):
        s += "Z"
    s_clean = re.sub(r"[zZ]$", "+00:00", s)
    s_clean = re.sub(r"([+-]\d\d)(\d\d)$", r"\1:\2", s_clean)
    try:
        dt = datetime.fromisoformat(s_clean)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    except Exception:
        return None


def parse_kp_rows(rows: List[Any]) -> List[Dict[str, Any]]:
    """Normalise SWPC noaa-planetary-k-index.json rows."""
    if not isinstance(rows, list):
        raise TypeError("Kp payload must be an array")
    out: List[Dict[str, Any]] = []
    for r in rows:
        time_val = None
        kp_val = None
        if isinstance(r, (list, tuple)):
            if len(r) > 0 and r[0] == "time_tag":
                continue
            if len(r) >= 2:
                time_val, kp_val = r[0], r[1]
        elif isinstance(r, dict):
            time_val = r.get("time_tag")
            kp_val = r.get("Kp")
            if kp_val is None:
                kp_val = r.get("kp")
            if kp_val is None:
                kp_val = r.get("kp_index")
        else:
            continue

        if kp_val is None:
            continue
        try:
            v = float(kp_val)
        except (ValueError, TypeError):
            continue
        if not time_val or not math.isfinite(v) or v < 0 or v > 9:
            continue

        iso_str = _parse_iso_to_sec_iso(time_val)
        if iso_str is None:
            continue

        out.append({"time": iso_str, "kp": _round(v, 2)})

    out.sort(key=lambda a: a["time"])
    return out


def parse_solar_wind_summary(speed: Any, mag: Any) -> Dict[str, Any]:
    """Merge SWPC summary products (solar-wind-speed.json + solar-wind-mag-field.json)."""
    s = speed[0] if isinstance(speed, list) and len(speed) > 0 else speed
    m = mag[0] if isinstance(mag, list) and len(mag) > 0 else mag
    t = None
    if isinstance(s, dict) and s.get("time_tag"):
        t = s["time_tag"]
    elif isinstance(m, dict) and m.get("time_tag"):
        t = m["time_tag"]

    def num(v: Any) -> Optional[float]:
        if v is None or v == "":
            return None
        try:
            val = float(v)
            return val if math.isfinite(val) else None
        except (ValueError, TypeError):
            return None

    time_str = _parse_iso_to_sec_iso(t) if t else None
    speed_val = (
        num(s.get("proton_speed") if s.get("proton_speed") is not None else s.get("WindSpeed"))
        if isinstance(s, dict)
        else None
    )
    bt_val = (
        num(m.get("bt") if m.get("bt") is not None else m.get("Bt"))
        if isinstance(m, dict)
        else None
    )
    bz_val = (
        num(m.get("bz_gsm") if m.get("bz_gsm") is not None else m.get("Bz"))
        if isinstance(m, dict)
        else None
    )

    return {
        "time": time_str,
        "speedKms": speed_val,
        "btNt": bt_val,
        "bzNt": bz_val,
    }


def kp_to_g_scale(kp: float) -> str:
    """NOAA geomagnetic storm scale from Kp: G0 (none) .. G5 (extreme)."""
    if not math.isfinite(kp):
        raise ValueError("kp must be finite")
    if kp >= 9:
        return "G5"
    if kp >= 8:
        return "G4"
    if kp >= 7:
        return "G3"
    if kp >= 6:
        return "G2"
    if kp >= 5:
        return "G1"
    return "G0"


def aurora_boundary_latitude(kp: float) -> float:
    """Equatorward boundary of the auroral oval (geomagnetic latitude, deg) on the night side for a given Kp."""
    if not math.isfinite(kp) or kp < 0 or kp > 9:
        raise ValueError("kp must be in [0, 9]")
    return _round(66.5 - 2.04 * kp, 2)


def geomagnetic_coordinates(lat: float, lng: float) -> Dict[str, float]:
    """Centred-dipole geomagnetic latitude/longitude (deg) of a geographic point."""
    p, l = lat * RAD, lng * RAD
    pp, pl = GEOMAG_POLE["lat"] * RAD, GEOMAG_POLE["lng"] * RAD
    sin_m = math.sin(p) * math.sin(pp) + math.cos(p) * math.cos(pp) * math.cos(l - pl)
    mlat = math.asin(max(-1.0, min(1.0, sin_m))) * DEG
    y = math.cos(p) * math.sin(l - pl)
    x = math.cos(pp) * math.sin(p) - math.sin(pp) * math.cos(p) * math.cos(l - pl)
    return {
        "geomagLat": _round(mlat, 3),
        "geomagLng": _round(math.atan2(y, x) * DEG, 3),
    }


def aurora_visibility(lat: float, lng: float, kp: float) -> Dict[str, Any]:
    """Aurora chance for an observer from Kp."""
    if not isinstance(lat, (int, float)) or not math.isfinite(lat) or abs(lat) > 90:
        raise ValueError("lat must be a number in [-90, 90]")
    if not isinstance(lng, (int, float)) or not math.isfinite(lng) or abs(lng) > 180:
        raise ValueError("lng must be a number in [-180, 180]")
    geomag = geomagnetic_coordinates(lat, lng)
    geomag_lat = geomag["geomagLat"]
    boundary = aurora_boundary_latitude(kp)
    view_line = _round(boundary - 4.5, 2)
    abs_m = abs(geomag_lat)
    if abs_m >= boundary + 12:
        likelihood = "polar-cap"
    elif abs_m >= boundary:
        likelihood = "overhead"
    elif abs_m >= view_line:
        likelihood = "horizon"
    else:
        likelihood = "unlikely"
    return {
        "kp": kp,
        "gScale": kp_to_g_scale(kp),
        "geomagLat": geomag_lat,
        "hemisphere": "north" if geomag_lat >= 0 else "south",
        "boundaryGeomagLatDeg": boundary,
        "viewLineGeomagLatDeg": view_line,
        "likelihood": likelihood,
        "marginDeg": _round(abs_m - boundary, 2),
    }


def geomagnetic_to_geographic(mlat: float, mlng: float) -> Dict[str, float]:
    """Convert geomagnetic (dipole) coordinates back to geographic (deg)."""
    pp, pl = GEOMAG_POLE["lat"] * RAD, GEOMAG_POLE["lng"] * RAD
    m, ml = mlat * RAD, mlng * RAD
    sin_p = math.sin(m) * math.sin(pp) + math.cos(m) * math.cos(pp) * math.cos(ml)
    lat = math.asin(max(-1.0, min(1.0, sin_p)))
    y = math.cos(m) * math.sin(ml)
    x = math.sin(pp) * math.cos(m) * math.cos(ml) - math.cos(pp) * math.sin(m)
    lng_rad = pl + math.atan2(y, -x)
    lng = ((lng_rad * DEG + 540.0) % 360.0) - 180.0
    return {"lat": lat * DEG, "lng": lng}


def aurora_oval(kp: float, *, steps: int = 120) -> Dict[str, Any]:
    """Auroral oval equatorward boundary as geographic polylines for both hemispheres."""
    b = aurora_boundary_latitude(kp)

    def ring(sign: float) -> List[List[float]]:
        pts: List[List[float]] = []
        for i in range(steps + 1):
            mlng = -180.0 + (360.0 * i) / steps
            g = geomagnetic_to_geographic(sign * b, mlng)
            pts.append([_round(g["lat"], 3), _round(g["lng"], 3)])
        return pts

    return {
        "kp": kp,
        "boundaryGeomagLatDeg": b,
        "north": ring(1.0),
        "south": ring(-1.0),
    }

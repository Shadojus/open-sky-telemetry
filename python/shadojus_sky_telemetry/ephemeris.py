"""Deterministic, offline Sun & Moon ephemeris.

Ported faithfully from open-sky-telemetry src/ephemeris.mjs.
Python 3.9 stdlib only.
"""

from datetime import datetime, timezone, timedelta
import math
import re
import time
from typing import Any, Dict, List, Optional, Tuple, Union

RAD = math.pi / 180.0
DEG = 180.0 / math.pi
SYNODIC_MONTH_DAYS = 29.530588853
AU_KM = 149597870.7
EARTH_RADIUS_KM = 6378.137

SUN_ALTITUDES = {
    "sunrise": -0.833,
    "civil": -6.0,
    "nautical": -12.0,
    "astronomical": -18.0,
    "goldenHigh": 6.0,
    "goldenLow": -4.0,
}

MOON_PHASE_NAMES = [
    "New Moon",
    "Waxing Crescent",
    "First Quarter",
    "Waxing Gibbous",
    "Full Moon",
    "Waning Gibbous",
    "Last Quarter",
    "Waning Crescent",
]

_EPOCH_UTC = datetime(1970, 1, 1, tzinfo=timezone.utc)


def _round(x: Optional[float], d: int = 3) -> Optional[float]:
    if x is None:
        return None
    factor = 10**d
    return math.floor(x * factor + 0.5) / factor


def _iso(ms: Optional[float]) -> Optional[str]:
    if ms is None:
        return None
    sec = int(math.floor(ms / 1000.0 + 0.5))
    dt = _EPOCH_UTC + timedelta(seconds=sec)
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _to_iso_ms(ms: float) -> str:
    ms_int = int(math.floor(ms))
    dt = _EPOCH_UTC + timedelta(milliseconds=ms_int)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def norm360(x: float) -> float:
    return ((x % 360.0) + 360.0) % 360.0


def norm180(x: float) -> float:
    v = norm360(x)
    return v - 360.0 if v > 180.0 else v


def sind(x: float) -> float:
    return math.sin(x * RAD)


def cosd(x: float) -> float:
    return math.cos(x * RAD)


def to_millis(t: Any = None) -> float:
    """Parse ms | datetime | ISO string | None(now) into epoch milliseconds."""
    ms = _parse_millis(t)
    if not abs(ms) <= 8.64e15:
        raise ValueError("timestamp out of range")
    return ms


def _parse_millis(t: Any = None) -> float:
    if t is None or t == "":
        return time.time() * 1000.0
    if isinstance(t, (int, float)):
        if not math.isfinite(t):
            raise ValueError("timestamp must be finite")
        return float(t * 1000.0 if t < 1e11 else t)
    if isinstance(t, datetime):
        if t.tzinfo is None:
            t = t.replace(tzinfo=timezone.utc)
        return (t - _EPOCH_UTC).total_seconds() * 1000.0
    if isinstance(t, str):
        s = t.strip()
        if re.match(r"^-?\d+(\.\d+)?$", s):
            val = float(s)
            if not math.isfinite(val):
                raise ValueError("timestamp must be finite")
            return float(val * 1000.0 if val < 1e11 else val)
        try:
            s_clean = re.sub(r"[zZ]$", "+00:00", s)
            s_clean = re.sub(r"([+-]\d\d)(\d\d)$", r"\1:\2", s_clean)
            extra_ms = 0.0
            m_frac = re.match(r"^(.*[T ]\d\d:\d\d:\d\d)\.(\d+)(.*)$", s_clean)
            if m_frac:
                s_clean = m_frac.group(1) + m_frac.group(3)
                extra_ms = float(f"0.{m_frac.group(2)}") * 1000.0
            dt = datetime.fromisoformat(s_clean)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return (dt - _EPOCH_UTC).total_seconds() * 1000.0 + extra_ms
        except Exception:
            raise ValueError(f"invalid timestamp: {t}")
    raise TypeError(f"invalid timestamp type: {type(t)}")


def julian_date(ms: float) -> float:
    return ms / 86400000.0 + 2440587.5


def julian_centuries(ms: float) -> float:
    return (julian_date(ms) - 2451545.0) / 36525.0


def gmst_deg(ms: float) -> float:
    """Greenwich mean sidereal time in degrees (IAU 1982)."""
    jd = julian_date(ms)
    t = (jd - 2451545.0) / 36525.0
    return norm360(
        280.46061837
        + 360.98564736629 * (jd - 2451545.0)
        + 0.000387933 * t * t
        - (t * t * t) / 38710000.0
    )


def obliquity(t: float) -> float:
    """Mean obliquity + nutation correction (degrees)."""
    eps0 = (
        23.0
        + (26.0 + (21.448 - t * (46.815 + t * (0.00059 - t * 0.001813))) / 60.0)
        / 60.0
    )
    omega = 125.04 - 1934.136 * t
    return eps0 + 0.00256 * cosd(omega)


def solar_coordinates(ms: float) -> Dict[str, float]:
    """Geocentric apparent solar coordinates."""
    t = julian_centuries(ms)
    l0 = norm360(280.46646 + t * (36000.76983 + t * 0.0003032))
    m = 357.52911 + t * (35999.05029 - 0.0001537 * t)
    e = 0.016708634 - t * (0.000042037 + 0.0000001267 * t)
    c = (
        sind(m) * (1.914602 - t * (0.004817 + 0.000014 * t))
        + sind(2 * m) * (0.019993 - 0.000101 * t)
        + sind(3 * m) * 0.000289
    )
    true_long = l0 + c
    v = m + c
    r = (1.000001018 * (1.0 - e * e)) / (1.0 + e * cosd(v))
    omega = 125.04 - 1934.136 * t
    lambda_deg = true_long - 0.00569 - 0.00478 * sind(omega)
    eps = obliquity(t)
    decl = math.asin(sind(eps) * sind(lambda_deg)) * DEG
    ra = norm360(math.atan2(cosd(eps) * sind(lambda_deg), cosd(lambda_deg)) * DEG)
    y = math.tan((eps / 2.0) * RAD) ** 2
    eot_rad = (
        y * math.sin(2 * l0 * RAD)
        - 2 * e * math.sin(m * RAD)
        + 4 * e * y * math.sin(m * RAD) * math.cos(2 * l0 * RAD)
        - 0.5 * y * y * math.sin(4 * l0 * RAD)
        - 1.25 * e * e * math.sin(2 * m * RAD)
    )
    return {
        "eclipticLongitudeDeg": norm360(lambda_deg),
        "declinationDeg": decl,
        "rightAscensionDeg": ra,
        "distanceAu": r,
        "obliquityDeg": eps,
        "equationOfTimeMin": 4.0 * eot_rad * DEG,
    }


def refraction_deg(alt_deg: float) -> float:
    """Atmospheric refraction (degrees) to add to a geometric altitude (Saemundsson)."""
    if alt_deg < -1.9:
        return 0.0
    h = max(alt_deg, -1.9)
    return (1.02 / math.tan((h + 10.3 / (h + 5.11)) * RAD)) / 60.0


def equatorial_to_horizontal(
    ra_deg: float, dec_deg: float, lat: float, lng: float, ms: float
) -> Dict[str, float]:
    """Equatorial (RA/Dec, deg) to horizontal for an observer. Azimuth from north, clockwise."""
    h_deg = norm360(gmst_deg(ms) + lng - ra_deg)
    sin_alt = sind(lat) * sind(dec_deg) + cosd(lat) * cosd(dec_deg) * cosd(h_deg)
    alt = math.asin(max(-1.0, min(1.0, sin_alt))) * DEG
    az = norm360(
        math.atan2(
            -cosd(dec_deg) * sind(h_deg),
            sind(dec_deg) * cosd(lat) - cosd(dec_deg) * cosd(h_deg) * sind(lat),
        )
        * DEG
    )
    return {"altitudeDeg": alt, "azimuthDeg": az, "hourAngleDeg": norm180(h_deg)}


def _check_lat_lng(lat: float, lng: float) -> None:
    if not isinstance(lat, (int, float)) or not math.isfinite(lat) or lat < -90 or lat > 90:
        raise ValueError("lat must be a number in [-90, 90]")
    if not isinstance(lng, (int, float)) or not math.isfinite(lng) or lng < -180 or lng > 180:
        raise ValueError("lng must be a number in [-180, 180]")


def subsolar_point(timestamp: Any) -> Dict[str, float]:
    """Geographic point where the Sun is at the zenith."""
    ms = to_millis(timestamp)
    s = solar_coordinates(ms)
    return {"lat": s["declinationDeg"], "lng": norm180(s["rightAscensionDeg"] - gmst_deg(ms))}


def sun_position(lat: float, lng: float, timestamp: Any = None) -> Dict[str, Any]:
    """Sun position for an observer at a timestamp."""
    _check_lat_lng(lat, lng)
    ms = to_millis(timestamp)
    s = solar_coordinates(ms)
    h = equatorial_to_horizontal(s["rightAscensionDeg"], s["declinationDeg"], lat, lng, ms)
    sub = subsolar_point(ms)
    return {
        "altitudeDeg": _round(h["altitudeDeg"] + refraction_deg(h["altitudeDeg"]), 4),
        "trueAltitudeDeg": _round(h["altitudeDeg"], 4),
        "azimuthDeg": _round(h["azimuthDeg"], 4),
        "hourAngleDeg": _round(h["hourAngleDeg"], 4),
        "declinationDeg": _round(s["declinationDeg"], 4),
        "rightAscensionDeg": _round(s["rightAscensionDeg"], 4),
        "eclipticLongitudeDeg": _round(s["eclipticLongitudeDeg"], 4),
        "distanceAu": _round(s["distanceAu"], 6),
        "equationOfTimeMin": _round(s["equationOfTimeMin"], 3),
        "subsolarLat": _round(sub["lat"], 4),
        "subsolarLng": _round(sub["lng"], 4),
    }


def terminator(
    timestamp: Any = None, *, steps: int = 180, altitude_deg: float = 0.0
) -> Dict[str, Any]:
    """Day/night terminator as [lat, lng] points (lng -180..180) for a given Sun altitude."""
    ms = to_millis(timestamp)
    sub = subsolar_point(ms)
    s_lat, s_lng = sub["lat"], sub["lng"]
    pts: List[List[float]] = []
    dec = 1e-9 if s_lat == 0 else s_lat
    for i in range(steps + 1):
        lng = -180.0 + (360.0 * i) / steps
        h = (lng - s_lng) * RAD
        a = math.sin(dec * RAD)
        b = math.cos(dec * RAD) * math.cos(h)
        s = math.sin(altitude_deg * RAD)
        rr = math.hypot(a, b)
        alpha = math.atan2(b, a) * DEG
        as_ = math.asin(max(-1.0, min(1.0, s / rr))) * DEG
        c1 = norm180(as_ - alpha)
        c2 = norm180(180.0 - as_ - alpha)
        lat = c1 if abs(c1) <= 90 else c2
        pts.append([_round(max(-90.0, min(90.0, lat)), 4), _round(lng, 4)])
    return {
        "subsolar": {"lat": _round(s_lat, 4), "lng": _round(s_lng, 4)},
        "altitudeDeg": altitude_deg,
        "nightPole": "south" if s_lat >= 0 else "north",
        "points": pts,
    }


def _local_day_start_utc(ms: float, lng: float) -> float:
    local_ms = ms + (lng / 15.0) * 3600000.0
    return math.floor(local_ms / 86400000.0) * 86400000.0


def _solar_event(
    day_utc: float, lat: float, lng: float, h0: float, rising: bool
) -> Dict[str, Any]:
    t = day_utc + 43200000.0 - (lng / 15.0) * 3600000.0
    for _ in range(5):
        s = solar_coordinates(t)
        denom = cosd(lat) * cosd(s["declinationDeg"])
        cos_h = (sind(h0) - sind(lat) * sind(s["declinationDeg"])) / denom
        if cos_h > 1:
            return {"ms": None, "state": "below"}
        if cos_h < -1:
            return {"ms": None, "state": "above"}
        h = math.acos(cos_h) * DEG
        minutes = 720.0 - 4.0 * lng - s["equationOfTimeMin"] + (-4.0 * h if rising else 4.0 * h)
        t = day_utc + minutes * 60000.0
    return {"ms": t, "state": "cross"}


def _solar_noon(day_utc: float, lng: float) -> float:
    t = day_utc + 43200000.0 - (lng / 15.0) * 3600000.0
    for _ in range(3):
        t = day_utc + (720.0 - 4.0 * lng - solar_coordinates(t)["equationOfTimeMin"]) * 60000.0
    return t


def sun_times(lat: float, lng: float, timestamp: Any = None) -> Dict[str, Any]:
    """Rise/set/twilight/golden-hour times for observer's local solar date."""
    _check_lat_lng(lat, lng)
    ms = to_millis(timestamp)
    day = _local_day_start_utc(ms, lng)

    def ev(h0: float, rising: bool) -> Dict[str, Any]:
        return _solar_event(day, lat, lng, h0, rising)

    rise = ev(SUN_ALTITUDES["sunrise"], True)
    set_ = ev(SUN_ALTITUDES["sunrise"], False)
    noon = _solar_noon(day, lng)
    noon_s = solar_coordinates(noon)
    noon_alt = equatorial_to_horizontal(
        noon_s["rightAscensionDeg"], noon_s["declinationDeg"], lat, lng, noon
    )["altitudeDeg"]

    def pair(h0: float) -> Tuple[Optional[str], Optional[str]]:
        return _iso(ev(h0, True)["ms"]), _iso(ev(h0, False)["ms"])

    civil_dawn, civil_dusk = pair(SUN_ALTITUDES["civil"])
    nautical_dawn, nautical_dusk = pair(SUN_ALTITUDES["nautical"])
    astronomical_dawn, astronomical_dusk = pair(SUN_ALTITUDES["astronomical"])
    golden_high_rise, golden_high_set = pair(SUN_ALTITUDES["goldenHigh"])
    golden_low_rise, golden_low_set = pair(SUN_ALTITUDES["goldenLow"])

    polar = None
    if rise["state"] == "below":
        polar = "polar-night"
    elif rise["state"] == "above":
        polar = "midnight-sun"

    day_length_min = (
        _round((set_["ms"] - rise["ms"]) / 60000.0, 1)
        if (rise["ms"] is not None and set_["ms"] is not None)
        else (1440.0 if polar == "midnight-sun" else 0.0)
    )

    dt_day = _EPOCH_UTC + timedelta(milliseconds=day)
    return {
        "date": dt_day.strftime("%Y-%m-%d"),
        "sunrise": _iso(rise["ms"]),
        "solarNoon": _iso(noon),
        "sunset": _iso(set_["ms"]),
        "solarNoonAltitudeDeg": _round(noon_alt, 3),
        "dayLengthMin": day_length_min,
        "polar": polar,
        "civilDawn": civil_dawn,
        "civilDusk": civil_dusk,
        "nauticalDawn": nautical_dawn,
        "nauticalDusk": nautical_dusk,
        "astronomicalDawn": astronomical_dawn,
        "astronomicalDusk": astronomical_dusk,
        "goldenHour": {
            "morning": {"start": golden_low_rise, "end": golden_high_rise},
            "evening": {"start": golden_high_set, "end": golden_low_set},
        },
        "blueHour": {
            "morning": {"start": civil_dawn, "end": golden_low_rise},
            "evening": {"start": golden_low_set, "end": civil_dusk},
        },
    }


def lunar_coordinates(ms: float) -> Dict[str, float]:
    """Geocentric Moon coordinates (Astronomical Almanac low-precision series)."""
    t = julian_centuries(ms)
    lambda_deg = norm360(
        218.32
        + 481267.881 * t
        + 6.29 * sind(135.0 + 477198.87 * t)
        - 1.27 * sind(259.3 - 413335.36 * t)
        + 0.66 * sind(235.7 + 890534.22 * t)
        + 0.21 * sind(269.9 + 954397.74 * t)
        - 0.19 * sind(357.5 + 35999.05 * t)
        - 0.11 * sind(186.5 + 966404.03 * t)
    )
    beta = (
        5.13 * sind(93.3 + 483202.02 * t)
        + 0.28 * sind(228.2 + 960400.89 * t)
        - 0.28 * sind(318.3 + 6003.15 * t)
        - 0.17 * sind(217.6 - 407332.21 * t)
    )
    parallax = (
        0.9508
        + 0.0518 * cosd(135.0 + 477198.87 * t)
        + 0.0095 * cosd(259.3 - 413335.36 * t)
        + 0.0078 * cosd(235.7 + 890534.22 * t)
        + 0.0028 * cosd(269.9 + 954397.74 * t)
    )
    eps = obliquity(t)
    ra = norm360(
        math.atan2(
            sind(lambda_deg) * cosd(eps) - math.tan(beta * RAD) * sind(eps),
            cosd(lambda_deg),
        )
        * DEG
    )
    dec = math.asin(sind(beta) * cosd(eps) + cosd(beta) * sind(eps) * sind(lambda_deg)) * DEG
    return {
        "eclipticLongitudeDeg": lambda_deg,
        "eclipticLatitudeDeg": beta,
        "parallaxDeg": parallax,
        "distanceKm": EARTH_RADIUS_KM / sind(parallax),
        "rightAscensionDeg": ra,
        "declinationDeg": dec,
    }


def phase_name(phase: float) -> str:
    """Name for a phase fraction 0..1 (0 new, 0.25 first quarter, 0.5 full, 0.75 last quarter)."""
    w = 1.0 / SYNODIC_MONTH_DAYS
    p = ((phase % 1.0) + 1.0) % 1.0
    if p < w or p > 1.0 - w:
        return MOON_PHASE_NAMES[0]
    if abs(p - 0.25) < w:
        return MOON_PHASE_NAMES[2]
    if abs(p - 0.5) < w:
        return MOON_PHASE_NAMES[4]
    if abs(p - 0.75) < w:
        return MOON_PHASE_NAMES[6]
    if p < 0.25:
        return MOON_PHASE_NAMES[1]
    if p < 0.5:
        return MOON_PHASE_NAMES[3]
    if p < 0.75:
        return MOON_PHASE_NAMES[5]
    return MOON_PHASE_NAMES[7]


def moon_phase(timestamp: Any = None) -> Dict[str, Any]:
    """Lunar phase (0..1), illuminated fraction, age in days and phase name."""
    ms = to_millis(timestamp)
    sun = solar_coordinates(ms)
    moon = lunar_coordinates(ms)
    elong = norm360(moon["eclipticLongitudeDeg"] - sun["eclipticLongitudeDeg"])
    phase = elong / 360.0
    cos_psi = cosd(moon["eclipticLatitudeDeg"]) * cosd(
        moon["eclipticLongitudeDeg"] - sun["eclipticLongitudeDeg"]
    )
    psi = math.acos(max(-1.0, min(1.0, cos_psi)))
    r_km = sun["distanceAu"] * AU_KM
    i = math.atan2(r_km * math.sin(psi), moon["distanceKm"] - r_km * math.cos(psi))
    illumination = (1.0 + math.cos(i)) / 2.0
    return {
        "phase": _round(phase, 4),
        "illumination": _round(illumination, 4),
        "ageDays": _round(phase * SYNODIC_MONTH_DAYS, 2),
        "phaseName": phase_name(phase),
        "elongationDeg": _round(psi * DEG, 3),
        "waxing": phase < 0.5,
    }


def moon_position(lat: float, lng: float, timestamp: Any = None) -> Dict[str, Any]:
    """Moon topocentric position for an observer."""
    _check_lat_lng(lat, lng)
    ms = to_millis(timestamp)
    m = lunar_coordinates(ms)
    h = equatorial_to_horizontal(m["rightAscensionDeg"], m["declinationDeg"], lat, lng, ms)
    topo_alt = h["altitudeDeg"] - m["parallaxDeg"] * cosd(h["altitudeDeg"])
    return {
        "altitudeDeg": _round(topo_alt + refraction_deg(topo_alt), 4),
        "trueAltitudeDeg": _round(topo_alt, 4),
        "azimuthDeg": _round(h["azimuthDeg"], 4),
        "distanceKm": _round(m["distanceKm"], 1),
        "rightAscensionDeg": _round(m["rightAscensionDeg"], 4),
        "declinationDeg": _round(m["declinationDeg"], 4),
        "eclipticLongitudeDeg": _round(m["eclipticLongitudeDeg"], 4),
        "eclipticLatitudeDeg": _round(m["eclipticLatitudeDeg"], 4),
    }


def moon_times(lat: float, lng: float, timestamp: Any = None) -> Dict[str, Any]:
    """Moonrise / moonset during the observer's local solar date."""
    _check_lat_lng(lat, lng)
    ms = to_millis(timestamp)
    day = _local_day_start_utc(ms, lng) - (lng / 15.0) * 3600000.0

    def g(t: float) -> float:
        m = lunar_coordinates(t)
        h = equatorial_to_horizontal(
            m["rightAscensionDeg"], m["declinationDeg"], lat, lng, t
        )["altitudeDeg"]
        return h - (0.7275 * m["parallaxDeg"] - 0.5667)

    rise: Optional[float] = None
    set_: Optional[float] = None
    step = 600000.0
    t0 = day
    v0 = g(t0)
    above_at_start = v0 > 0
    any_cross = False
    t1 = day + step
    while t1 <= day + 86400000.0:
        v1 = g(t1)
        if (v0 <= 0 and v1 > 0) or (v0 > 0 and v1 <= 0):
            a, b, va = t0, t1, v0
            for _ in range(25):
                m_t = (a + b) / 2.0
                vm = g(m_t)
                if (va <= 0) == (vm <= 0):
                    a, va = m_t, vm
                else:
                    b = m_t
            tc = (a + b) / 2.0
            if v0 <= 0 and rise is None:
                rise = tc
            if v0 > 0 and set_ is None:
                set_ = tc
            any_cross = True
        t0, v0 = t1, v1
        t1 += step
    return {
        "moonrise": _iso(rise),
        "moonset": _iso(set_),
        "alwaysUp": not any_cross and above_at_start,
        "alwaysDown": not any_cross and not above_at_start,
    }


def ephemeris(lat: float, lng: float, timestamp: Any = None) -> Dict[str, Any]:
    """Full Sun + Moon ephemeris for (lat, lng, timestamp)."""
    _check_lat_lng(lat, lng)
    ms = to_millis(timestamp)
    sun = sun_position(lat, lng, ms)
    true_alt = sun["trueAltitudeDeg"]
    is_day = true_alt > SUN_ALTITUDES["sunrise"]
    if is_day:
        light_phase = "golden-hour" if true_alt < SUN_ALTITUDES["goldenHigh"] else "day"
    elif true_alt > SUN_ALTITUDES["civil"]:
        light_phase = "civil-twilight"
    elif true_alt > SUN_ALTITUDES["nautical"]:
        light_phase = "nautical-twilight"
    elif true_alt > SUN_ALTITUDES["astronomical"]:
        light_phase = "astronomical-twilight"
    else:
        light_phase = "night"

    sun_dict = {**sun, **sun_times(lat, lng, ms)}
    moon_dict = {**moon_position(lat, lng, ms), **moon_phase(ms), **moon_times(lat, lng, ms)}
    return {
        "lat": lat,
        "lng": lng,
        "timestamp": _to_iso_ms(ms),
        "lightPhase": light_phase,
        "sun": sun_dict,
        "moon": moon_dict,
    }

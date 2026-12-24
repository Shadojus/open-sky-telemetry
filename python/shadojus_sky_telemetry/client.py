"""Client and catalogue management for shadojus_sky_telemetry.

Ported faithfully from open-sky-telemetry src/index.mjs.
Python 3.9 stdlib only.
"""

from datetime import datetime, timezone, timedelta
import gzip
import json
import math
import os
from pathlib import Path
import re
import stat
import tempfile
import time
import uuid
from typing import Any, Dict, List, Optional, Union
import urllib.parse
import urllib.request

from .ephemeris import (
    ephemeris,
    to_millis,
)
from .orbit import (
    classify_orbit,
    ground_track,
    look_angles,
    next_passes,
    normalize_elements,
    parse_tle_text,
    satellite_position,
)
from .spaceweather import (
    aurora_boundary_latitude,
    aurora_oval,
    aurora_visibility,
    kp_to_g_scale,
    parse_kp_rows,
    parse_solar_wind_summary,
)

VERSION = "1.1.0"
ALLOWED_HOSTS = ("celestrak.org", "services.swpc.noaa.gov")
GROUPS = ("stations", "science", "weather", "starlink")
CELESTRAK_GROUPS = (
    "stations",
    "visual",
    "weather",
    "noaa",
    "goes",
    "resource",
    "science",
    "geo",
    "active",
    "starlink",
    "oneweb",
    "gnss",
    "amateur",
    "cubesat",
    "last-30-days",
)
UPSTREAM = {
    "celestrakGp": lambda group: f"https://celestrak.org/NORAD/elements/gp.php?GROUP={urllib.parse.quote(group)}&FORMAT=json",
    "celestrakGpById": lambda norad_id: f"https://celestrak.org/NORAD/elements/gp.php?CATNR={int(norad_id)}&FORMAT=json",
    "kp": "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json",
    "windSpeed": "https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json",
    "windMag": "https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json",
}

# CelesTrak groups that refresh each bundled group. The Starlink group has thousands of
# objects, so its few sampled satellites are fetched one by one instead.
LIVE_SOURCES: Dict[str, Any] = {
    "stations": ("stations",),
    "science": ("visual", "science"),
    "weather": ("weather",),
    "starlink": "by-id",
}
# CelesTrak updates GP data about every two hours and asks clients not to fetch a group more often.
GP_CACHE_MS = 2 * 60 * 60 * 1000.0
SPACE_WEATHER_CACHE_MS = 5 * 60 * 1000.0
FAILURE_TTL_MS = 30_000.0

_seed_cache: Optional[Dict[str, Any]] = None
_world_cache: Optional[Dict[str, Any]] = None
_sources_cache: Optional[Dict[str, Any]] = None


def load_seed() -> Dict[str, Any]:
    """Load bundled data/seed.json."""
    global _seed_cache
    if _seed_cache is not None:
        return _seed_cache
    path = Path(__file__).parent / "data" / "seed.json"
    if path.exists():
        with open(path, "r", encoding="utf-8") as f:
            _seed_cache = json.load(f)
            return _seed_cache
    try:
        import importlib.resources as resources

        content = resources.read_text("shadojus_sky_telemetry.data", "seed.json")
        _seed_cache = json.loads(content)
        return _seed_cache
    except Exception as e:
        raise RuntimeError(f"could not load seed.json: {e}")


def load_sources() -> Dict[str, Any]:
    """Load bundled data/SOURCES.json."""
    global _sources_cache
    if _sources_cache is not None:
        return _sources_cache
    path = Path(__file__).parent / "data" / "SOURCES.json"
    if path.exists():
        with open(path, "r", encoding="utf-8") as f:
            _sources_cache = json.load(f)
            return _sources_cache
    try:
        import importlib.resources as resources

        content = resources.read_text("shadojus_sky_telemetry.data", "SOURCES.json")
        _sources_cache = json.loads(content)
        return _sources_cache
    except Exception as e:
        raise RuntimeError(f"could not load SOURCES.json: {e}")


def load_world_satellites() -> Dict[str, Any]:
    """Larger bundled catalogue (about 530 objects: stations, visual, weather, science, GNSS, amateur)."""
    global _world_cache
    if _world_cache is None:
        path = Path(__file__).parent / "data" / "satellites-world.json.gz"
        with gzip.open(path, "rt", encoding="utf-8") as f:
            _world_cache = json.load(f)
    return _world_cache


def _private_cache_dir() -> Optional[Path]:
    """Per-user cache directory (0700), or None when the path is a link or belongs to someone else."""
    try:
        uid = os.getuid() if hasattr(os, "getuid") else -1
        d = Path(tempfile.gettempdir()) / f"open-sky-telemetry-{uid if uid >= 0 else 'user'}"
        d.mkdir(mode=0o700, parents=True, exist_ok=True)
        st = os.lstat(d)
        if not stat.S_ISDIR(st.st_mode):
            return None
        if uid >= 0 and (st.st_uid != uid or (st.st_mode & 0o077) != 0):
            return None
        return d
    except OSError:
        return None


def assert_allowed_url(url: str) -> str:
    """Throw unless url is https:// on an allow-listed host (no credentials, default port)."""
    try:
        u = urllib.parse.urlparse(url)
    except Exception:
        raise ValueError(f"blocked: invalid URL {url}")
    if u.scheme != "https":
        raise ValueError(f"blocked: only https is allowed ({u.scheme})")
    if u.username or u.password:
        raise ValueError("blocked: credentials in URL")
    if u.port and u.port != 443:
        raise ValueError("blocked: non-default port")
    hostname = (u.hostname or "").lower()
    if hostname not in ALLOWED_HOSTS:
        raise ValueError(f"blocked: host {hostname} is not allow-listed")
    return url


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Refuse redirects: they would leave the host allow-list."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def fetch_json(url: str, *, timeout_sec: float = 15.0, max_bytes: int = 8_000_000) -> Any:
    """Allow-listed JSON GET with timeout + size cap."""
    safe_url = assert_allowed_url(url)
    req = urllib.request.Request(
        safe_url,
        headers={
            "Accept": "application/json",
            "User-Agent": f"open-sky-telemetry/{VERSION}",
        },
    )
    with _opener.open(req, timeout=timeout_sec) as resp:
        content = resp.read(max_bytes + 1)
        if len(content) > max_bytes:
            raise ValueError("upstream payload too large")
        return json.loads(content.decode("utf-8"))


def fetch_celestrak_gp(group: str = "stations") -> List[Dict[str, Any]]:
    """Live CelesTrak GP group -> validated OMM records."""
    if group not in CELESTRAK_GROUPS:
        raise ValueError(f"unsupported CelesTrak group: {group}")
    url = UPSTREAM["celestrakGp"](group)
    rows = fetch_json(url)
    if not isinstance(rows, list):
        raise ValueError("CelesTrak response is not an array")
    out = []
    for r in rows:
        try:
            normalize_elements(r)
            out.append(r)
        except Exception:
            pass
    return out


def fetch_celestrak_by_id(norad_id: int) -> List[Dict[str, Any]]:
    """Live CelesTrak GP record(s) for one catalogue number."""
    wanted = int(norad_id)
    if wanted <= 0:
        raise ValueError("norad_id must be a positive integer")
    rows = fetch_json(UPSTREAM["celestrakGpById"](wanted))
    if not isinstance(rows, list):
        raise ValueError("CelesTrak response is not an array")
    out = []
    for r in rows:
        try:
            if normalize_elements(r)["noradId"] == wanted:
                out.append(r)
        except Exception:
            pass
    return out


_REAL_FETCH_JSON = fetch_json


def fetch_kp_index() -> List[Dict[str, Any]]:
    """Live NOAA SWPC planetary Kp (last 7 days, 3-hourly)."""
    rows = parse_kp_rows(fetch_json(UPSTREAM["kp"]))
    if not rows:
        raise ValueError("SWPC Kp payload contained no valid rows")
    return rows


def fetch_solar_wind() -> Dict[str, Any]:
    """Live NOAA SWPC solar wind summary (speed, Bt, Bz)."""
    s = fetch_json(UPSTREAM["windSpeed"])
    m = fetch_json(UPSTREAM["windMag"])
    return parse_solar_wind_summary(s, m)


def _num(v: Any, name: str, lo: float, hi: float) -> float:
    try:
        n = float(v)
    except (ValueError, TypeError):
        raise ValueError(f"{name} must be a number in [{lo}, {hi}]")
    if not math.isfinite(n) or n < lo or n > hi:
        raise ValueError(f"{name} must be a number in [{lo}, {hi}]")
    return n


def _round(x: Optional[float], d: int = 3) -> Optional[float]:
    if x is None:
        return None
    factor = 10**d
    return math.floor(x * factor + 0.5) / factor


def _to_iso_ms(ms: float) -> str:
    dt = datetime(1970, 1, 1, tzinfo=timezone.utc) + timedelta(milliseconds=int(math.floor(ms)))
    return dt.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


class SatelliteNotFound(KeyError):
    """Unknown satellite id or name. A KeyError whose message reads like any other error."""

    def __str__(self) -> str:
        return str(self.args[0]) if self.args else ""


class SkyTelemetry:
    """Catalogue + engines bound together. Deterministic for a given seed + timestamp."""

    def __init__(
        self,
        seed: Optional[Dict[str, Any]] = None,
        cache_ms: float = GP_CACHE_MS,
        *,
        catalog: str = "seed",
    ):
        """catalog="world" swaps the 42 curated satellites for the larger bundled catalogue.

        cache_ms is how long live orbital elements are kept (space weather: at most 5 minutes).
        """
        if catalog not in ("seed", "world"):
            raise ValueError("catalog must be 'seed' or 'world'")
        if seed is None:
            seed = load_seed()
            if catalog == "world":
                world = load_world_satellites()
                seed = {**seed, "generatedAt": world.get("builtAt", seed.get("generatedAt")), "satellites": world["satellites"]}
        self.catalog = catalog
        self.cache_ms = cache_ms
        self._live: Dict[str, Any] = {}
        self._failed: Dict[str, Any] = {}
        self.set_seed(seed)

    def _once(self, key: str, load: Any) -> Any:
        """Run a refresh; a failure is remembered briefly so an outage is not hammered."""
        now = time.time() * 1000.0
        failed = self._failed.get(key)
        if failed and now - failed["at"] < min(FAILURE_TTL_MS, self.cache_ms):
            raise failed["err"]
        try:
            value = load()
        except Exception as exc:
            self._failed[key] = {"at": now, "err": exc}
            raise
        self._failed.pop(key, None)
        return value

    def ensure_live(self, group: str = "stations") -> Dict[str, Any]:
        """Refresh one CelesTrak group (cached for cache_ms, 2 hours by default) with graceful seed fallback."""
        try:
            self._once(f"gp:{group}", lambda: self.refresh_from_celestrak(group))
            return {"isLive": True, "fallback": False}
        except Exception as exc:
            return {"isLive": False, "fallback": True, "liveError": str(exc)}

    def ensure_live_for(self, group: Optional[str] = None) -> Dict[str, Any]:
        """Refresh the elements a query uses: one catalogue group, or every group when none is given.

        isLive is true only when all of them are live; the first failure stops the run, so an
        outage costs one attempt. Satellites added by hand (add_tle) have no upstream.
        """
        groups = [group] if group else list(dict.fromkeys(s["group"] for s in self.sats.values()))
        any_live = False
        try:
            for g in groups:
                src = LIVE_SOURCES.get(g) or ((g,) if g in CELESTRAK_GROUPS else None)
                if src == "by-id":
                    ids = [s["noradId"] for s in self.sats.values() if s["group"] == g]
                    if not ids:
                        continue
                    key = f"gp:{g}-sample"

                    def load_sample(ids: List[int] = ids, g: str = g) -> List[Dict[str, Any]]:
                        rows: List[Dict[str, Any]] = []
                        for norad_id in ids:
                            # A decayed object answers with plain text; anything else ends the run.
                            try:
                                rows.extend(fetch_celestrak_by_id(norad_id))
                            except json.JSONDecodeError:
                                pass
                        if not rows:
                            raise ValueError(f"upstream celestrak.org returned no elements for {g}")
                        return rows

                    self._once(key, lambda key=key, load_sample=load_sample: self._refresh(key, load_sample, lambda existing: existing["group"] if existing else None))
                    any_live = True
                elif src:
                    for name in src:
                        self._once(f"gp:{name}", lambda name=name: self.refresh_from_celestrak(name))
                    any_live = True
            return {"isLive": any_live, "fallback": False}
        except Exception as exc:
            return {"isLive": False, "fallback": True, "liveError": str(exc)}

    def set_seed(self, seed: Dict[str, Any]) -> None:
        self.seed = seed
        self.sats: Dict[int, Dict[str, Any]] = {}
        for s in seed.get("satellites", []):
            self._add(s["omm"], s.get("group", "other"), s.get("sourceId", "celestrak-gp"))

    def _add(self, omm: Dict[str, Any], group: str, source_id: str) -> Dict[str, Any]:
        el = normalize_elements(omm)
        self.sats[el["noradId"]] = {
            "noradId": el["noradId"],
            "name": el["name"],
            "group": group,
            "sourceId": source_id,
            "orbitClass": classify_orbit(el),
            "omm": omm,
            "el": el,
        }
        return el

    @staticmethod
    def summary(s: Dict[str, Any]) -> Dict[str, Any]:
        e = s["el"]
        return {
            "noradId": s["noradId"],
            "name": s["name"],
            "group": s["group"],
            "orbitClass": s["orbitClass"],
            "intlDesignator": e.get("intlDesignator"),
            "epoch": e["epoch"],
            "inclinationDeg": e["inclinationDeg"],
            "eccentricity": e["eccentricity"],
            "periodMin": _round(e["periodMin"], 2),
            "perigeeKm": _round(e["perigeeKm"], 1),
            "apogeeKm": _round(e["apogeeKm"], 1),
            "sourceId": s["sourceId"],
        }

    def resolve(self, id_or_name: Any) -> Dict[str, Any]:
        """Resolve by NORAD id (number/string) or case-insensitive name/substring."""
        if id_or_name is None or id_or_name == "":
            raise ValueError("satellite id is required")
        try:
            n = int(id_or_name)
            if n in self.sats:
                return self.sats[n]
        except (ValueError, TypeError):
            pass

        q = str(id_or_name).strip().lower()
        hit = None
        for s in self.sats.values():
            nm = s["name"].lower()
            if nm == q:
                return s
            if hit is None and q in nm:
                hit = s
        if hit is None and q in ("iss", "tiangong", "hubble"):
            alias_map = {"iss": 25544, "tiangong": 48274, "hubble": 20580}
            return self.resolve(alias_map[q])
        if hit is None:
            raise SatelliteNotFound(f"unknown satellite: {id_or_name}")
        return hit

    def list_satellites(
        self,
        group: Optional[str] = None,
        q: Optional[str] = None,
        limit: int = 100,
    ) -> List[Dict[str, Any]]:
        """List satellites in catalogue matching filters."""
        if group and group not in GROUPS and not any(s["group"] == group for s in self.sats.values()):
            raise ValueError(f"unknown group: {group}")
        limit = int(_num(limit, "limit", 1, 500))
        ql = str(q).lower() if q else None
        out = []
        for s in self.sats.values():
            if group and s["group"] != group:
                continue
            if ql and ql not in s["name"].lower() and str(s["noradId"]) != ql:
                continue
            out.append(SkyTelemetry.summary(s))
        return out[:limit]

    def get_satellite(self, id_or_name: Any) -> Dict[str, Any]:
        """Get satellite summary and original OMM dict."""
        s = self.resolve(id_or_name)
        return {**SkyTelemetry.summary(s), "omm": s["omm"]}

    def position(self, id_or_name: Any, timestamp: Any = None, *, live: bool = False) -> Dict[str, Any]:
        """Get sub-satellite position at timestamp."""
        meta = self.ensure_live_for(self.resolve(id_or_name)["group"]) if live else {"isLive": False, "fallback": False}
        s = self.resolve(id_or_name)
        pos = satellite_position(s["el"], timestamp)
        pos["group"] = s["group"]
        pos.update(meta)
        return pos

    def look(
        self,
        id_or_name: Any,
        lat: float,
        lng: float,
        timestamp: Any = None,
        *,
        height_m: float = 0.0,
    ) -> Dict[str, Any]:
        """Get look angles from observer to satellite at timestamp."""
        s = self.resolve(id_or_name)
        return look_angles(
            s["el"],
            _num(lat, "lat", -90.0, 90.0),
            _num(lng, "lng", -180.0, 180.0),
            timestamp,
            height_m=height_m,
        )

    def ground_track(
        self,
        id_or_name: Any,
        *,
        start: Any = None,
        minutes: Optional[float] = None,
        step_sec: float = 60.0,
    ) -> List[Dict[str, Any]]:
        """Compute ground track for satellite."""
        s = self.resolve(id_or_name)
        return ground_track(s["el"], start=start, minutes=minutes, step_sec=step_sec)

    def overhead(
        self,
        lat: float,
        lng: float,
        timestamp: Any = None,
        *,
        min_elevation_deg: float = 0.0,
        group: Optional[str] = None,
        limit: int = 25,
        height_m: float = 0.0,
        live: bool = False,
    ) -> Dict[str, Any]:
        """Satellites above min_elevation_deg for an observer, highest first."""
        lat = _num(lat, "lat", -90.0, 90.0)
        lng = _num(lng, "lng", -180.0, 180.0)
        min_elevation_deg = _num(min_elevation_deg, "min_elevation_deg", -90.0, 90.0)
        limit = int(_num(limit, "limit", 1, 500))
        if group and group not in GROUPS and not any(s["group"] == group for s in self.sats.values()):
            raise ValueError(f"unknown group: {group}")
        meta = self.ensure_live_for(group) if live else {"isLive": False, "fallback": False}
        ms = to_millis(timestamp)
        out = []
        for s in self.sats.values():
            if group and s["group"] != group:
                continue
            try:
                la = look_angles(s["el"], lat, lng, ms, height_m=height_m)
                if la["elevationDeg"] >= min_elevation_deg:
                    out.append({**la, "group": s["group"], "orbitClass": s["orbitClass"]})
            except Exception:
                pass
        out.sort(key=lambda a: a["elevationDeg"], reverse=True)
        return {
            "lat": lat,
            "lng": lng,
            "timestamp": _to_iso_ms(ms),
            "minElevationDeg": min_elevation_deg,
            "count": len(out),
            **meta,
            "satellites": out[:limit],
        }

    def next_passes(
        self,
        id_or_name: Any,
        lat: float,
        lng: float,
        *,
        hours: float = 24.0,
        start: Any = None,
        min_elevation_deg: float = 10.0,
        height_m: float = 0.0,
        live: bool = False,
    ) -> List[Dict[str, Any]]:
        """Predict passes over an observer."""
        lat = _num(lat, "lat", -90.0, 90.0)
        lng = _num(lng, "lng", -180.0, 180.0)
        hours = _num(hours, "hours", 0.01, 240.0)
        min_elevation_deg = _num(min_elevation_deg, "min_elevation_deg", -90.0, 90.0)
        if live:
            self.ensure_live_for(self.resolve(id_or_name)["group"])
        s = self.resolve(id_or_name)
        return next_passes(
            s["el"],
            lat,
            lng,
            hours=hours,
            start=start,
            min_elevation_deg=min_elevation_deg,
            height_m=height_m,
        )

    def ephemeris(self, lat: float, lng: float, timestamp: Any = None) -> Dict[str, Any]:
        """Sun and Moon ephemeris for observer."""
        return ephemeris(
            _num(lat, "lat", -90.0, 90.0),
            _num(lng, "lng", -180.0, 180.0),
            timestamp,
        )

    def space_weather(
        self,
        lat: Optional[float] = None,
        lng: Optional[float] = None,
        *,
        live: bool = False,
    ) -> Dict[str, Any]:
        """Seed (or live) Kp + solar wind, with optional observer aurora verdict."""
        if (lat is not None) != (lng is not None):
            raise ValueError("both lat and lng are required when either is provided")
        snap = self.seed.get("spaceWeather", {})
        source = "seed"
        is_live = False
        fallback = False
        live_error: Optional[str] = None
        if live:
            try:
                cached = self._live.get("sw")
                now = time.time() * 1000.0
                if cached and now - cached["at"] < min(self.cache_ms, SPACE_WEATHER_CACHE_MS):
                    kp_series = cached["v"]["kpSeries"]
                    solar_wind = cached["v"]["solarWind"]
                else:
                    kp_series = fetch_kp_index()
                    try:
                        solar_wind = fetch_solar_wind()
                    except Exception:
                        solar_wind = snap.get("solarWind")
                    self._live["sw"] = {"at": now, "v": {"kpSeries": kp_series, "solarWind": solar_wind}}
                source = "live"
                is_live = True
            except Exception as exc:
                kp_series = snap.get("kpSeries", [])
                solar_wind = snap.get("solarWind")
                source = "seed"
                is_live = False
                fallback = True
                live_error = str(exc)
        else:
            kp_series = snap.get("kpSeries", [])
            solar_wind = snap.get("solarWind")

        latest = kp_series[-1] if kp_series else {"time": None, "kp": 0.0}
        kp = latest["kp"]
        recent_8 = kp_series[-8:] if len(kp_series) >= 8 else kp_series
        kp_max_24h = max((r["kp"] for r in recent_8), default=kp)
        result: Dict[str, Any] = {
            "source": source,
            "isLive": is_live,
            "fallback": fallback,
            **({"liveError": live_error} if live_error else {}),
            "kp": {
                "time": latest["time"],
                "value": kp,
                "gScale": kp_to_g_scale(kp),
                "auroraBoundaryGeomagLatDeg": aurora_boundary_latitude(kp),
            },
            "kpMax24h": kp_max_24h,
            "kpSeries": kp_series[-24:],
            "solarWind": solar_wind,
            "attribution": "NOAA Space Weather Prediction Center",
        }
        if lat is not None and lng is not None:
            result["aurora"] = aurora_visibility(
                _num(lat, "lat", -90.0, 90.0),
                _num(lng, "lng", -180.0, 180.0),
                kp,
            )
        return result

    def aurora_oval(self, kp: float) -> Dict[str, Any]:
        """Compute aurora oval polylines for Kp."""
        return aurora_oval(_num(kp, "kp", 0.0, 9.0))

    def refresh_from_celestrak(
        self, group: str = "stations", *, as_group: Optional[str] = None
    ) -> Dict[str, Any]:
        """Merge a live CelesTrak group into the catalogue (kept for cache_ms per group).

        Known satellites are updated in place and keep their group. Objects the catalogue does
        not know are added only for "stations" (new crew and cargo vehicles) or when as_group
        names the group to file them under.
        """
        if group not in CELESTRAK_GROUPS:
            raise ValueError(f"unsupported CelesTrak group: {group}")
        add_as = as_group or ("stations" if group == "stations" else None)
        r = self._refresh(
            f"gp:{group}",
            lambda: fetch_celestrak_gp(group),
            lambda existing: existing["group"] if existing else add_as,
        )
        return {"group": group, **r}

    def _refresh(self, key: str, load: Any, group_for: Any) -> Dict[str, Any]:
        """Load rows once per cache_ms (memory, then the per-user disk cache, then upstream) and merge them."""
        at = time.time() * 1000.0
        mem = self._live.get(key)
        if mem and at - mem["at"] < self.cache_ms:
            return {"updated": 0, "cached": True}
        # A patched fetch_json (tests, custom transports) must never read or write the shared disk cache.
        cache_dir = _private_cache_dir() if self.cache_ms > 0 and fetch_json is _REAL_FETCH_JSON else None
        disk_path = cache_dir / (re.sub(r"[^a-z0-9-]", "-", key) + ".json") if cache_dir else None
        rows: Optional[List[Dict[str, Any]]] = None
        from_disk = False
        if disk_path is not None:
            try:
                parsed = json.loads(disk_path.read_text(encoding="utf-8"))
                age = at - float(parsed["at"])
                if isinstance(parsed.get("rows"), list) and 0 <= age < self.cache_ms:
                    rows, at, from_disk = parsed["rows"], float(parsed["at"]), True
            except Exception:
                pass  # missing, stale or corrupt cache file
        if rows is None:
            rows = load()
            if disk_path is not None:
                part = disk_path.with_name(f"{disk_path.name}.{uuid.uuid4()}")
                try:
                    fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    with os.fdopen(fd, "w", encoding="utf-8") as f:
                        json.dump({"at": at, "rows": rows}, f)
                    os.replace(part, disk_path)
                except OSError:
                    try:
                        os.unlink(part)
                    except OSError:
                        pass
        updated = 0
        for r in rows:
            try:
                g = group_for(self.sats.get(int(r["NORAD_CAT_ID"])))
                if not g:
                    continue
                self._add(r, g, "celestrak-gp")
                updated += 1
            except Exception:
                pass  # invalid record
        self._live[key] = {"at": at}
        return {"updated": updated, "cached": from_disk}

    def add_tle(self, text: str, group: str = "custom") -> int:
        """Load extra satellites from TLE text."""
        els = parse_tle_text(text)
        for e in els:
            omm = {
                "OBJECT_NAME": e["name"],
                "OBJECT_ID": e.get("intlDesignator"),
                "EPOCH": e["epoch"],
                "MEAN_MOTION": e["meanMotionRevPerDay"],
                "ECCENTRICITY": e["eccentricity"],
                "INCLINATION": e["inclinationDeg"],
                "RA_OF_ASC_NODE": e["raanDeg"],
                "ARG_OF_PERICENTER": e["argPerigeeDeg"],
                "MEAN_ANOMALY": e["meanAnomalyDeg"],
                "NORAD_CAT_ID": e["noradId"],
                "BSTAR": e.get("bstar", 0.0),
                "MEAN_MOTION_DOT": e.get("meanMotionDot", 0.0),
            }
            self._add(omm, group, "user-tle")
        return len(els)

    def sources(self) -> Dict[str, Any]:
        return load_sources()

    def health(self) -> Dict[str, Any]:
        now = time.time() * 1000.0
        ages = [(now - s["el"]["epochMs"]) / 86400000.0 for s in self.sats.values()]
        return {
            "status": "ok",
            "version": VERSION,
            "catalog": self.catalog,
            "satellites": len(self.sats),
            "seedGeneratedAt": self.seed.get("generatedAt"),
            "oldestElementAgeDays": _round(max(ages), 2) if ages else None,
            "newestElementAgeDays": _round(min(ages), 2) if ages else None,
        }

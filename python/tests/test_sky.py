"""Comprehensive unit and parity test suite for shadojus_sky_telemetry.

Tests include:
- Parity verification with Node reference outputs in python/tests/fixtures/parity.json:
  * Sun alt/az within 0.01 deg
  * Sun/Moon event times within 60 s
  * Moon phase and illumination within 0.001
  * Satellite lat/lng within 0.01 deg and altitude within 0.1 km
  * Pass count equal and AOS/TCA/LOS within 5 s
  * Aurora visibility and boundary results exact match
- TLE parsing unit tests:
  * ISS TLE parsing
  * Line checksum validation & failure detection
  * Alpha-5 catalogue number decoding
  * Multi-line TLE block parsing (2-line & 3-line)
- SkyTelemetry client unit tests:
  * Seed loading, resolving by NORAD ID, name, and aliases (iss, tiangong, hubble)
  * Overhead satellite calculation and ranking
  * Ground track generation
  * Add custom TLE
  * Health status and metadata
- Ephemeris unit tests:
  * to_millis with diverse inputs
  * Day/night terminator computation
- Network safety and mock live fetchers:
  * URL allow-list enforcement
  * Mock tests for fetch_celestrak_gp and fetch_kp_index
- CLI subprocess smoke tests.
"""

from datetime import datetime, timezone
import json
import math
import os
import shutil
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import MagicMock, patch

# Ensure the package is importable regardless of test invocation directory
_PKG_DIR = Path(__file__).resolve().parents[1]
if str(_PKG_DIR) not in sys.path:
    sys.path.insert(0, str(_PKG_DIR))

from shadojus_sky_telemetry import (
    load_seed,
    load_world_satellites,
    SkyTelemetry,
    assert_allowed_url,
    aurora_boundary_latitude,
    aurora_oval,
    aurora_visibility,
    decode_catalog_number,
    ephemeris,
    fetch_celestrak_gp,
    fetch_kp_index,
    geomagnetic_coordinates,
    ground_track,
    kp_to_g_scale,
    look_angles,
    moon_phase,
    moon_position,
    moon_times,
    next_passes,
    normalize_elements,
    parse_tle,
    parse_tle_text,
    satellite_position,
    sun_position,
    sun_times,
    terminator,
    tle_checksum,
    to_millis,
)


def _parse_iso(s: str) -> datetime:
    s_clean = s.replace("Z", "+00:00").replace("z", "+00:00")
    dt = datetime.fromisoformat(s_clean)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


class TestSkyParity(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        fixtures_dir = Path(__file__).resolve().parent / "fixtures"
        cls.fixture_path = fixtures_dir / "parity.json"
        with open(cls.fixture_path, "r", encoding="utf-8") as f:
            cls.parity = json.load(f)

        seed_path = _PKG_DIR / "shadojus_sky_telemetry" / "data" / "seed.json"
        with open(seed_path, "r", encoding="utf-8") as f:
            cls.seed = json.load(f)

    def test_sun_parity(self):
        """Sun alt/az within 0.01 deg and event times within 60 s."""
        for item in self.parity["ephemeris"]:
            lat = item["lat"]
            lng = item["lng"]
            t = item["timestamp"]
            calc_sun = sun_position(lat, lng, t)
            exp_sun = item["sun"]

            self.assertAlmostEqual(
                calc_sun["altitudeDeg"], exp_sun["altitudeDeg"], delta=0.01
            )
            self.assertAlmostEqual(
                calc_sun["azimuthDeg"], exp_sun["azimuthDeg"], delta=0.01
            )

            calc_st = sun_times(lat, lng, t)
            exp_st = item["sunTimes"]
            self.assertEqual(calc_st["date"], exp_st["date"])
            self.assertEqual(calc_st["polar"], exp_st["polar"])

            for time_key in ["sunrise", "solarNoon", "sunset", "civilDawn", "civilDusk"]:
                t_calc = calc_st[time_key]
                t_exp = exp_st[time_key]
                if t_exp is None:
                    self.assertIsNone(t_calc)
                else:
                    self.assertIsNotNone(t_calc)
                    dt_calc = _parse_iso(t_calc)
                    dt_exp = _parse_iso(t_exp)
                    diff_sec = abs((dt_calc - dt_exp).total_seconds())
                    self.assertLessEqual(
                        diff_sec,
                        60.0,
                        f"Sun event {time_key} diff {diff_sec}s > 60s at {item['name']} {t}",
                    )

    def test_moon_parity(self):
        """Moon phase/illumination within 0.001 and moonrise/moonset within 60 s."""
        for item in self.parity["ephemeris"]:
            lat = item["lat"]
            lng = item["lng"]
            t = item["timestamp"]

            calc_ph = moon_phase(t)
            exp_ph = item["moonPhase"]
            self.assertAlmostEqual(calc_ph["phase"], exp_ph["phase"], delta=0.001)
            self.assertAlmostEqual(
                calc_ph["illumination"], exp_ph["illumination"], delta=0.001
            )
            self.assertEqual(calc_ph["phaseName"], exp_ph["phaseName"])
            self.assertEqual(calc_ph["waxing"], exp_ph["waxing"])

            calc_mt = moon_times(lat, lng, t)
            exp_mt = item["moonTimes"]
            self.assertEqual(calc_mt["alwaysUp"], exp_mt["alwaysUp"])
            self.assertEqual(calc_mt["alwaysDown"], exp_mt["alwaysDown"])

            for time_key in ["moonrise", "moonset"]:
                t_calc = calc_mt[time_key]
                t_exp = exp_mt[time_key]
                if t_exp is None:
                    self.assertIsNone(t_calc)
                else:
                    self.assertIsNotNone(t_calc)
                    dt_calc = _parse_iso(t_calc)
                    dt_exp = _parse_iso(t_exp)
                    diff_sec = abs((dt_calc - dt_exp).total_seconds())
                    self.assertLessEqual(
                        diff_sec,
                        60.0,
                        f"Moon event {time_key} diff {diff_sec}s > 60s at {item['name']} {t}",
                    )

    def test_orbit_position_and_look_parity(self):
        """Satellite lat/lng within 0.01 deg & altitude within 0.1 km."""
        for o in self.parity["orbit"]:
            nid = o["noradId"]
            s = next(x for x in self.seed["satellites"] if x["noradId"] == nid)
            omm = s["omm"]

            for exp_pos in o["positions"]:
                calc_pos = satellite_position(omm, exp_pos["timestamp"])
                self.assertAlmostEqual(
                    calc_pos["lat"], exp_pos["lat"], delta=0.01, msg=f"Lat mismatch for {nid}"
                )
                self.assertAlmostEqual(
                    calc_pos["lng"], exp_pos["lng"], delta=0.01, msg=f"Lng mismatch for {nid}"
                )
                self.assertAlmostEqual(
                    calc_pos["altitudeKm"],
                    exp_pos["altitudeKm"],
                    delta=0.1,
                    msg=f"Altitude mismatch for {nid}",
                )
                self.assertEqual(calc_pos["sunlit"], exp_pos["sunlit"])

            calc_look = look_angles(omm, 52.52, 13.405, "2026-11-28T12:00:00Z")
            exp_look = o["look"]
            self.assertAlmostEqual(calc_look["azimuthDeg"], exp_look["azimuthDeg"], delta=0.1)
            self.assertAlmostEqual(calc_look["elevationDeg"], exp_look["elevationDeg"], delta=0.1)
            self.assertAlmostEqual(calc_look["rangeKm"], exp_look["rangeKm"], delta=1.0)
            self.assertEqual(calc_look["sunlit"], exp_look["sunlit"])

    def test_pass_parity(self):
        """Pass count equal and AOS/TCA/LOS within 5 s."""
        for o in self.parity["orbit"]:
            nid = o["noradId"]
            s = next(x for x in self.seed["satellites"] if x["noradId"] == nid)
            calc_passes = next_passes(
                s["omm"], 52.52, 13.405, hours=24.0, start="2026-11-28T12:00:00Z"
            )
            exp_passes = o["passes"]
            self.assertEqual(
                len(calc_passes),
                len(exp_passes),
                f"Pass count mismatch for noradId={nid}: {len(calc_passes)} vs {len(exp_passes)}",
            )
            for cp, ep in zip(calc_passes, exp_passes):
                for time_key in ["aos", "tca", "los"]:
                    dt_calc = _parse_iso(cp[time_key])
                    dt_exp = _parse_iso(ep[time_key])
                    diff_sec = abs((dt_calc - dt_exp).total_seconds())
                    self.assertLessEqual(
                        diff_sec,
                        5.0,
                        f"Pass {time_key} diff {diff_sec}s > 5s for noradId={nid}",
                    )
                self.assertEqual(cp["visible"], ep["visible"])
                self.assertEqual(cp["sunlit"], ep["sunlit"])
                self.assertAlmostEqual(cp["maxElevationDeg"], ep["maxElevationDeg"], delta=0.5)

    def test_space_weather_and_aurora_parity(self):
        """Aurora results, G-scale, and geomagnetic coordinates exact match."""
        for item in self.parity["gscale"]:
            kp = item["kp"]
            self.assertEqual(kp_to_g_scale(kp), item["g"])
            self.assertEqual(aurora_boundary_latitude(kp), item["boundary"])

        for item in self.parity["geomag"]:
            res = geomagnetic_coordinates(item["lat"], item["lng"])
            self.assertEqual(res["geomagLat"], item["geomagLat"])
            self.assertEqual(res["geomagLng"], item["geomagLng"])

        for item in self.parity["aurora"]:
            res = aurora_visibility(item["lat"], item["lng"], item["kp"])
            self.assertEqual(res, item["result"])


class TestOrbitAndTLE(unittest.TestCase):
    def setUp(self):
        self.iss_l1 = (
            "1 25544U 98067A   26332.04031741  .00004674  00000+0  90938-4 0  9999"
        )
        self.iss_l2 = (
            "2 25544  51.6312 209.2135 0007395  72.8625 287.3173 15.49639368597158"
        )

    def test_iss_tle_parsing(self):
        """Parse official ISS TLE and verify normalized elements."""
        el = parse_tle(self.iss_l1, self.iss_l2, "ISS (ZARYA)")
        self.assertEqual(el["noradId"], 25544)
        self.assertEqual(el["name"], "ISS (ZARYA)")
        self.assertAlmostEqual(el["inclinationDeg"], 51.6312, places=4)
        self.assertAlmostEqual(el["eccentricity"], 0.0007395, places=7)
        self.assertAlmostEqual(el["meanMotionRevPerDay"], 15.49639368, places=6)
        self.assertAlmostEqual(el["semiMajorAxisKm"], 6796.42, delta=0.1)
        self.assertAlmostEqual(el["perigeeKm"], 413.26, delta=0.2)
        self.assertAlmostEqual(el["apogeeKm"], 423.31, delta=0.2)

    def test_tle_checksum_failure(self):
        """Corrupted TLE checksum must raise ValueError."""
        corrupt_l1 = self.iss_l1[:-1] + "8"
        with self.assertRaises(ValueError):
            parse_tle(corrupt_l1, self.iss_l2)

        corrupt_l2 = self.iss_l2[:-1] + "0"
        with self.assertRaises(ValueError):
            parse_tle(self.iss_l1, corrupt_l2)

    def test_alpha5_catalog_decoding(self):
        """Alpha-5 catalogue numbers decode correctly, standard numbers parse, invalid reject."""
        self.assertEqual(decode_catalog_number("25544"), 25544)
        self.assertEqual(decode_catalog_number("A0001"), 100001)
        self.assertEqual(decode_catalog_number("B1234"), 111234)
        self.assertEqual(decode_catalog_number("Z9999"), 339999)

        # 'I' and 'O' are skipped in Alpha-5
        with self.assertRaises(ValueError):
            decode_catalog_number("I0001")
        with self.assertRaises(ValueError):
            decode_catalog_number("O0001")
        with self.assertRaises(ValueError):
            decode_catalog_number("INVALID")

    def test_parse_tle_text(self):
        """Parse a multi-line TLE block with 3 lines."""
        text = f"ISS\n{self.iss_l1}\n{self.iss_l2}"
        res = parse_tle_text(text)
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["name"], "ISS")
        self.assertEqual(res[0]["noradId"], 25544)


class TestSkyTelemetryClient(unittest.TestCase):
    def setUp(self):
        self.sky = SkyTelemetry()

    def test_resolve_and_aliases(self):
        self.assertEqual(self.sky.resolve(25544)["noradId"], 25544)
        self.assertEqual(self.sky.resolve("25544")["noradId"], 25544)
        self.assertEqual(self.sky.resolve("iss")["noradId"], 25544)
        self.assertEqual(self.sky.resolve("tiangong")["noradId"], 48274)
        self.assertEqual(self.sky.resolve("hubble")["noradId"], 20580)
        with self.assertRaises(KeyError):
            self.sky.resolve("nonexistent_satellite_xyz")

    def test_list_satellites(self):
        sats = self.sky.list_satellites(group="stations")
        self.assertGreaterEqual(len(sats), 1)
        self.assertTrue(all(s["group"] == "stations" for s in sats))

    def test_overhead_ranking(self):
        res = self.sky.overhead(52.52, 13.405, "2026-11-28T12:00:00Z", min_elevation_deg=0.0)
        self.assertIn("satellites", res)
        # Satellites must be sorted by elevation desc
        elevations = [s["elevationDeg"] for s in res["satellites"]]
        self.assertEqual(elevations, sorted(elevations, reverse=True))

    def test_ground_track(self):
        track = self.sky.ground_track(25544, start="2026-11-28T12:00:00Z", minutes=10, step_sec=60)
        self.assertEqual(len(track), 11)
        self.assertTrue(all("lat" in pt and "lng" in pt for pt in track))

    def test_add_tle(self):
        iss_l1 = "1 25544U 98067A   26332.04031741  .00004674  00000+0  90938-4 0  9999"
        iss_l2 = "2 25544  51.6312 209.2135 0007395  72.8625 287.3173 15.49639368597158"
        count = self.sky.add_tle(f"{iss_l1}\n{iss_l2}", group="custom")
        self.assertEqual(count, 1)

    def test_health_and_sources(self):
        h = self.sky.health()
        self.assertEqual(h["status"], "ok")
        self.assertEqual(h["version"], "1.1.0")
        srcs = self.sky.sources()
        self.assertIsInstance(srcs, dict)


class TestEphemerisHelpers(unittest.TestCase):
    def test_to_millis(self):
        # Numeric seconds vs millis
        self.assertEqual(to_millis(1718971200), 1718971200000.0)
        self.assertEqual(to_millis(1718971200000), 1718971200000.0)
        # ISO string with Z
        self.assertEqual(to_millis("2024-06-21T12:00:00Z"), 1718971200000.0)
        # None produces recent time
        self.assertGreater(to_millis(), 1700000000000.0)
        # Invalid input
        with self.assertRaises(ValueError):
            to_millis("not a timestamp")
        with self.assertRaises(ValueError):
            to_millis(float("nan"))

    def test_terminator(self):
        term = terminator("2024-06-21T12:00:00Z", steps=36)
        self.assertIn("subsolar", term)
        self.assertEqual(len(term["points"]), 37)
        self.assertEqual(term["nightPole"], "south")

    def test_to_millis_fractional_seconds_and_spaceweather_utc_offset(self):
        from shadojus_sky_telemetry.spaceweather import parse_kp_rows, parse_solar_wind_summary

        base_ms = to_millis("2026-11-28T12:00:00Z")
        self.assertEqual(to_millis("2026-11-28T12:00:00.5Z"), base_ms + 500.0)
        self.assertAlmostEqual(to_millis("2026-11-28T12:00:00.1234567Z"), base_ms + 123.4567, places=2)
        self.assertEqual(
            parse_solar_wind_summary({"time_tag": "2026-11-28T13:25:00+02:00", "proton_speed": 450}, None)["time"],
            "2026-11-28T11:25:00Z",
        )
        self.assertEqual(
            parse_kp_rows([{"time_tag": "2026-11-28T13:25:00+02:00", "Kp": 3}]),
            [{"time": "2026-11-28T11:25:00Z", "kp": 3.0}],
        )


class TestNetworkSafety(unittest.TestCase):
    def test_redirects_are_refused(self):
        """A redirect must not carry a request off the host allow-list."""
        from shadojus_sky_telemetry import client

        self.assertTrue(any(isinstance(h, client._NoRedirect) for h in client._opener.handlers))
        self.assertIsNone(client._NoRedirect().redirect_request(None, None, 302, "", {}, "https://example.com/"))

    def test_oversized_timestamp_and_control_characters(self):
        """Absurd timestamps are rejected; upstream names lose control characters."""
        from shadojus_sky_telemetry.ephemeris import to_millis
        from shadojus_sky_telemetry.orbit import _clean_text

        with self.assertRaises(ValueError):
            to_millis("1" + "0" * 22)
        self.assertEqual(_clean_text("\x1b[31mISS\x07\u202e\n", 64), "[31mISS")
        self.assertEqual(len(_clean_text("x" * 500, 64)), 64)

    def test_host_allowlist_rejection(self):
        """assert_allowed_url must refuse non-allowlisted hosts, non-https, and credentialed URLs."""
        with self.assertRaises(ValueError):
            assert_allowed_url("http://celestrak.org/elements")
        with self.assertRaises(ValueError):
            assert_allowed_url("https://example.com/data")
        with self.assertRaises(ValueError):
            assert_allowed_url("https://evil.org/malicious")
        with self.assertRaises(ValueError):
            assert_allowed_url("https://user:pass@celestrak.org/data")
        with self.assertRaises(ValueError):
            assert_allowed_url("https://celestrak.org:8443/data")

        self.assertEqual(
            assert_allowed_url("https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json"),
            "https://celestrak.org/NORAD/elements/gp.php?GROUP=stations&FORMAT=json",
        )
        self.assertEqual(
            assert_allowed_url("https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json"),
            "https://services.swpc.noaa.gov/products/noaa-planetary-k-index.json",
        )

    @patch("shadojus_sky_telemetry.client.fetch_json")
    def test_fetch_celestrak_gp_mocked(self, mock_fetch):
        mock_fetch.return_value = [
            {
                "OBJECT_NAME": "TEST SAT",
                "NORAD_CAT_ID": 99999,
                "EPOCH": "2026-11-28T00:00:00Z",
                "MEAN_MOTION": 15.0,
                "ECCENTRICITY": 0.001,
                "INCLINATION": 51.6,
                "RA_OF_ASC_NODE": 100.0,
                "ARG_OF_PERICENTER": 50.0,
                "MEAN_ANOMALY": 10.0,
            }
        ]
        res = fetch_celestrak_gp("stations")
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["NORAD_CAT_ID"], 99999)

    @patch("shadojus_sky_telemetry.client.fetch_json")
    def test_fetch_kp_index_mocked(self, mock_fetch):
        mock_fetch.return_value = [
            {"time_tag": "2026-11-28 00:00:00.000", "Kp": "3.33"}
        ]
        res = fetch_kp_index()
        self.assertEqual(len(res), 1)
        self.assertEqual(res[0]["kp"], 3.33)


def _keys(x):
    """Key structure of a JSON value, in order."""
    if isinstance(x, dict):
        return [(k, _keys(v)) for k, v in x.items()]
    if isinstance(x, list):
        return [_keys(v) for v in x[:1]]
    return None


def _differences(a, b, path="$"):
    """Paths where two JSON values differ; floats may differ in their last printed digit."""
    if isinstance(a, dict) and isinstance(b, dict):
        return [d for k in a.keys() | b.keys() for d in _differences(a.get(k), b.get(k), f"{path}.{k}")]
    if isinstance(a, list) and isinstance(b, list) and len(a) == len(b):
        return [d for i, (x, y) in enumerate(zip(a, b)) for d in _differences(x, y, f"{path}[{i}]")]
    if isinstance(a, (int, float)) and isinstance(b, (int, float)) and not isinstance(a, bool) and not isinstance(b, bool):
        return [] if abs(a - b) <= 2e-3 else [f"{path}: {a} != {b}"]
    return [] if a == b else [f"{path}: {a!r} != {b!r}"]


class TestLiveRefresh(unittest.TestCase):
    """Live refresh against a fake CelesTrak that answers with the seed's own records."""

    def setUp(self):
        self.seed = load_seed()
        self.by_id = {s["noradId"]: s["omm"] for s in self.seed["satellites"]}
        self.urls = []

    def _fake(self, fail=None):
        def fetch(url, **_kw):
            self.urls.append(url)
            if fail and fail in url:
                raise OSError("network down")
            if "CATNR=" in url:
                return [self.by_id[int(url.split("CATNR=")[1].split("&")[0])]]
            return [s["omm"] for s in self.seed["satellites"]]

        return fetch

    def _groups(self):
        return [u.split("GROUP=")[1].split("&")[0] for u in self.urls if "GROUP=" in u]

    def test_refreshes_the_group_that_is_asked_for(self):
        with patch("shadojus_sky_telemetry.client.fetch_json", self._fake()):
            sky = SkyTelemetry()
            self.assertEqual(sky.cache_ms, 2 * 60 * 60 * 1000)
            self.assertTrue(sky.position("NOAA 20", "2026-11-28T12:00:00Z", live=True)["isLive"])
            self.assertEqual(self._groups(), ["weather"])
            self.urls.clear()
            self.assertTrue(sky.ensure_live_for("starlink")["isLive"])
            self.assertEqual(len(self.urls), 8)
            self.assertTrue(all("CATNR=" in u for u in self.urls))
            self.urls.clear()
            self.assertTrue(sky.overhead(52.52, 13.405, "2026-11-28T12:00:00Z", live=True)["isLive"])
            self.assertEqual(self._groups(), ["stations", "visual", "science"])
            self.urls.clear()
            sky.overhead(52.52, 13.405, "2026-11-28T12:00:00Z", live=True)
            self.assertEqual(self.urls, [], "everything is cached for two hours")

    def test_partial_outage_is_a_fallback_and_stops_early(self):
        with patch("shadojus_sky_telemetry.client.fetch_json", self._fake(fail="GROUP=visual")):
            sky = SkyTelemetry()
            r = sky.overhead(52.52, 13.405, "2026-11-28T12:00:00Z", live=True)
            self.assertEqual((r["isLive"], r["fallback"]), (False, True))
            self.assertIn("network down", r["liveError"])
            self.assertEqual(self._groups(), ["stations", "visual"])
            sky.overhead(52.52, 13.405, "2026-11-28T12:00:00Z", live=True)
            self.assertEqual(self._groups(), ["stations", "visual"], "a failure is not retried at once")
            self.assertTrue(sky.ensure_live_for("stations")["isLive"])

    def test_as_group_files_unknown_objects(self):
        with patch("shadojus_sky_telemetry.client.fetch_json", self._fake()):
            sky = SkyTelemetry(seed={**self.seed, "satellites": [s for s in self.seed["satellites"] if s["group"] == "stations"]})
            self.assertEqual(sky.refresh_from_celestrak("weather")["updated"], 9)
            self.assertEqual(sky.refresh_from_celestrak("gnss", as_group="gnss")["updated"], len(self.seed["satellites"]))
            with self.assertRaises(ValueError):
                sky.refresh_from_celestrak("nope")

    def test_geostationary_and_world_catalog(self):
        sky = SkyTelemetry()
        t = "2026-11-28T12:00:00Z"
        p = sky.next_passes("METEOSAT-11", 52.52, 13.405, start=t, hours=24)
        self.assertEqual(len(p), 1)
        self.assertTrue(p[0]["continuous"])
        self.assertEqual(p[0]["durationSec"], 86400)
        self.assertIn("tcaRangeKm", p[0])
        self.assertEqual(sky.next_passes("METEOSAT-11", 52.52, 13.405, start=t, hours=24, min_elevation_deg=40), [])
        world = SkyTelemetry(catalog="world")
        self.assertEqual(len(world.sats), load_world_satellites()["count"])
        self.assertEqual(world.health()["catalog"], "world")
        with self.assertRaises(ValueError):
            SkyTelemetry(catalog="galaxy")
        with self.assertRaises(ValueError):
            sky.list_satellites(limit=0)


class TestCLISubprocessSmoke(unittest.TestCase):
    def _run_cli(self, *args):
        env = dict(os.environ)
        env["PYTHONPATH"] = str(_PKG_DIR)
        env["PYTHONDONTWRITEBYTECODE"] = "1"
        cmd = [sys.executable, "-B", "-m", "shadojus_sky_telemetry", *args]
        res = subprocess.run(cmd, env=env, capture_output=True, text=True)
        self.assertEqual(res.returncode, 0, f"CLI command {' '.join(args)} failed: {res.stderr}")
        return res.stdout

    def test_cli_ephemeris(self):
        out = self._run_cli("ephemeris", "--lat", "52.52", "--lng", "13.405", "--time", "2026-11-28T12:00:00Z", "--json")
        data = json.loads(out)
        self.assertEqual(data["lat"], 52.52)
        self.assertEqual(data["lng"], 13.405)
        self.assertIn("sun", data)
        self.assertIn("moon", data)

    def test_cli_satellites(self):
        out = self._run_cli("satellites", "--group", "stations", "--json")
        data = json.loads(out)
        self.assertEqual(list(data), ["count", "isLive", "fallback", "satellites"])
        self.assertEqual(data["count"], 9)
        self.assertTrue(any(s["noradId"] == 25544 for s in data["satellites"]))

    def test_cli_overhead(self):
        out = self._run_cli("overhead", "--lat", "52.52", "--lng", "13.405", "--time", "2026-11-28T12:00:00Z", "--json")
        data = json.loads(out)
        self.assertIn("satellites", data)
        self.assertIn("count", data)

    def test_cli_passes(self):
        out = self._run_cli("passes", "iss", "--lat", "52.52", "--lng", "13.405", "--time", "2026-11-28T12:00:00Z", "--json")
        data = json.loads(out)
        self.assertEqual(list(data), ["satellite", "noradId", "lat", "lng", "count", "isLive", "fallback", "passes"])
        self.assertEqual(data["count"], len(data["passes"]))
        self.assertGreaterEqual(data["count"], 1)

    def test_cli_world_catalog_and_exit_codes(self):
        data = json.loads(self._run_cli("satellites", "--catalog", "world", "--group", "gnss", "--json"))
        self.assertGreater(data["count"], 100)
        self.assertIn("geostationary", self._run_cli("passes", "METEOSAT-11", "52.52,13.405", "--time", "2026-11-28T12:00:00Z"))
        env = dict(os.environ, PYTHONPATH=str(_PKG_DIR), PYTHONDONTWRITEBYTECODE="1")
        bad = subprocess.run([sys.executable, "-B", "-m", "shadojus_sky_telemetry", "position", "no-such-satellite"], env=env, capture_output=True, text=True)
        self.assertEqual(bad.returncode, 2)
        self.assertEqual(bad.stderr.strip(), "error: unknown satellite: no-such-satellite")

    @unittest.skipUnless(shutil.which("node"), "node is not installed")
    def test_cli_json_matches_node_cli(self):
        """Both command lines print the same JSON for the same question."""
        node_cli = str(_PKG_DIR.parent / "src" / "cli.mjs")
        t = "2026-11-28T12:00:00Z"
        for args in (
            ["satellites", "--group", "weather", "--json"],
            ["passes", "ISS", "52.52,13.405", "--time", t, "--hours", "12", "--json"],
            ["passes", "METEOSAT-11", "52.52,13.405", "--time", t, "--json"],
            ["overhead", "52.52,13.405", "--time", t, "--json"],
            ["position", "hubble", "--time", t, "--json"],
            ["ephemeris", "--lat", "-33.87", "--lon", "151.21", "--time", t, "--json"],
            ["space-weather", "69.65,18.96", "--json"],
        ):
            py = json.loads(self._run_cli(*args))
            js = json.loads(subprocess.run(["node", node_cli, *args], capture_output=True, text=True, check=True).stdout)
            self.assertEqual(_keys(py), _keys(js), args)
            self.assertEqual(_differences(py, js), [], args)

    def test_cli_space_weather(self):
        out = self._run_cli("space-weather", "--lat", "69.65", "--lng", "18.96", "--json")
        data = json.loads(out)
        self.assertIn("kp", data)
        self.assertIn("aurora", data)

    def test_cli_sources(self):
        out = self._run_cli("sources", "--json")
        data = json.loads(out)
        self.assertIsInstance(data, (dict, list))


if __name__ == "__main__":
    unittest.main()

# shadojus-sky-telemetry

Deterministic, zero-dependency offline Sun & Moon ephemeris, Keplerian + J2 secular perturbation satellite orbit propagator, and NOAA SWPC space weather & aurora model for Python 3.9+.

Faithful Python stdlib port of `@shadojus/open-sky-telemetry` keeping identical algorithms, constants, rounding, and camelCase JSON keys so outputs remain 100% interchangeable across Python and Node.

## Features

- **Sun & Moon Ephemeris**: NOAA Solar Calculator / Meeus formulation (~0.01° Sun accuracy, ~1 min event timing), Astronomical Almanac low-precision lunar coordinates, topocentric parallax, atmospheric refraction, sunrise/sunset, civil/nautical/astronomical twilights, golden/blue hours, lunar phases, and day/night terminators.
- **Orbit Propagation**: Keplerian + J2 secular drift of RAAN, perigee, and mean anomaly with mean motion decay from first derivative. Supports classic 2-line/3-line TLEs (with Alpha-5 catalog numbers) and Space-Track / CelesTrak OMM JSON records. Predicts ground tracks, observer look angles (az/el/range), and passes (AOS, TCA, LOS, visibility).
- **Space Weather & Aurora**: NOAA SWPC Planetary K-Index parsing, NOAA G-scale (G0–G5), centered-dipole geomagnetic coordinates, night-side auroral oval boundaries, and observer aurora visibility likelihood.
- **Client & Bundled Seed**: `SkyTelemetry` loads a bundled snapshot of 42 curated satellites and recent space weather (`SkyTelemetry(catalog="world")` loads about 530). `live=True` refreshes the group a question touches from CelesTrak (at most once every two hours per group, cached in memory and in a per-user cache directory) or NOAA SWPC (five minutes), guarded by a strict host allow-list (`celestrak.org`, `services.swpc.noaa.gov`), and falls back to the snapshot when a source cannot be reached (`isLive`, `fallback`, `liveError`).
- **CLI**: `sky-telemetry` console script and `python -m shadojus_sky_telemetry` supporting `ephemeris`, `satellites`, `position`, `overhead`, `passes`, `space-weather`, and `sources` with `--json`, `--live` and `--catalog world`. The JSON is the same as the Node CLI prints. There is no REST or MCP server in the Python package.

## Quick Start

```python
from shadojus_sky_telemetry import SkyTelemetry, ephemeris, parse_tle

# Ephemeris
eph = ephemeris(52.52, 13.405, "2026-11-28T12:00:00Z")
print(eph["lightPhase"], eph["sun"]["altitudeDeg"], eph["moon"]["phaseName"])

# Satellite tracking with bundled seed
sky = SkyTelemetry()
iss_pos = sky.position("iss", "2026-11-28T12:00:00Z")
print(f"ISS lat={iss_pos['lat']}, lng={iss_pos['lng']}, alt={iss_pos['altitudeKm']} km")

# Upcoming passes over Berlin
passes = sky.next_passes("iss", 52.52, 13.405, hours=24)
for p in passes:
    print(f"{p['aos']} -> {p['los']} max el={p['maxElevationDeg']}° visible={p['visible']}")

# Space weather & aurora
sw = sky.space_weather(lat=69.65, lng=18.96)
print(f"Kp={sw['kp']['value']} ({sw['kp']['gScale']}), aurora={sw['aurora']['likelihood']}")
```

## CLI Usage

```bash
# Ephemeris
python -m shadojus_sky_telemetry ephemeris --lat 52.52 --lng 13.405 --json

# Overhead satellites
python -m shadojus_sky_telemetry overhead --lat 52.52 --lng 13.405 --min-elevation 10

# Next passes for ISS
python -m shadojus_sky_telemetry passes iss --lat 52.52 --lng 13.405 --hours 24

# Space weather snapshot
python -m shadojus_sky_telemetry space-weather --lat 69.65 --lng 18.96

# Real predictions: current elements instead of the bundled snapshot
python -m shadojus_sky_telemetry passes iss 52.52,13.405 --live
```

Without `--live`, results come from the bundled snapshot, whose orbital elements age within days.

## Running Tests

From repo root:

```bash
python -m unittest discover -s python/tests
```

## License

MIT

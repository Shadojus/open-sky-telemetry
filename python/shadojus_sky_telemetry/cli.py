"""Command-line interface for shadojus-sky-telemetry.

Zero dependencies, Python 3.9 stdlib only.
"""

import argparse
import json
import sys
from typing import Any, Callable, List, Optional

from .client import SkyTelemetry, VERSION, load_sources


def _loc(iso: Optional[str]) -> str:
    if not iso:
        return "—"
    return iso.replace("T", " ").replace(".000Z", " UTC").replace("Z", " UTC")


def _output(data: Any, as_json: bool, pretty_fn: Optional[Callable[[Any], str]] = None) -> None:
    if as_json or pretty_fn is None:
        print(json.dumps(data, indent=2))
    else:
        print(pretty_fn(data))


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="sky-telemetry",
        description=f"sky-telemetry {VERSION}: offline ephemeris, orbits & space weather",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {VERSION}")
    parser.add_argument("--json", action="store_true", help="output machine-readable JSON")

    subparsers = parser.add_subparsers(dest="subcommand", help="sub-command help")

    # ephemeris
    p_eph = subparsers.add_parser("ephemeris", help="Sun and Moon ephemeris")
    p_eph.add_argument("--lat", type=float, required=True, help="observer latitude [-90, 90]")
    p_eph.add_argument("--lng", type=float, required=True, help="observer longitude [-180, 180]")
    p_eph.add_argument("--time", type=str, default=None, help="timestamp (ISO-8601 or unix ms/s)")
    p_eph.add_argument("--json", action="store_true", help="output JSON")

    # satellites
    p_sat = subparsers.add_parser("satellites", help="list satellites in catalogue")
    p_sat.add_argument("--group", type=str, default=None, help="filter by group")
    p_sat.add_argument("--q", type=str, default=None, help="search query")
    p_sat.add_argument("--limit", type=int, default=500, help="maximum results")
    p_sat.add_argument("--json", action="store_true", help="output JSON")

    # position
    p_pos = subparsers.add_parser("position", help="satellite sub-satellite position")
    p_pos.add_argument("target", type=str, help="satellite noradId or name")
    p_pos.add_argument("--time", type=str, default=None, help="timestamp")
    p_pos.add_argument("--json", action="store_true", help="output JSON")

    # overhead
    p_over = subparsers.add_parser("overhead", help="satellites overhead")
    p_over.add_argument("--lat", type=float, required=True, help="observer latitude")
    p_over.add_argument("--lng", type=float, required=True, help="observer longitude")
    p_over.add_argument("--time", type=str, default=None, help="timestamp")
    p_over.add_argument("--min-elevation", type=float, default=0.0, dest="min_elevation", help="minimum elevation (deg)")
    p_over.add_argument("--group", type=str, default=None, help="filter by group")
    p_over.add_argument("--limit", type=int, default=25, help="maximum results")
    p_over.add_argument("--json", action="store_true", help="output JSON")

    # passes
    p_pass = subparsers.add_parser("passes", help="predict satellite passes")
    p_pass.add_argument("target", type=str, help="satellite noradId or name")
    p_pass.add_argument("--lat", type=float, required=True, help="observer latitude")
    p_pass.add_argument("--lng", type=float, required=True, help="observer longitude")
    p_pass.add_argument("--hours", type=float, default=24.0, help="window hours")
    p_pass.add_argument("--time", type=str, default=None, help="start timestamp")
    p_pass.add_argument("--min-elevation", type=float, default=10.0, dest="min_elevation", help="minimum culmination elevation")
    p_pass.add_argument("--json", action="store_true", help="output JSON")

    # space-weather
    p_sw = subparsers.add_parser("space-weather", help="space weather & aurora forecast")
    p_sw.add_argument("--lat", type=float, default=None, help="observer latitude")
    p_sw.add_argument("--lng", type=float, default=None, help="observer longitude")
    p_sw.add_argument("--live", action="store_true", help="fetch live SWPC products")
    p_sw.add_argument("--json", action="store_true", help="output JSON")

    # sources
    p_src = subparsers.add_parser("sources", help="data provenance and attribution")
    p_src.add_argument("--json", action="store_true", help="output JSON")

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)

    if not args.subcommand:
        parser.print_help()
        return 0

    sky = SkyTelemetry()
    as_json = getattr(args, "json", False)

    try:
        if args.subcommand == "ephemeris":
            e = sky.ephemeris(args.lat, args.lng, args.time)

            def pretty_eph(x: Any) -> str:
                sun = x["sun"]
                moon = x["moon"]
                golden = sun["goldenHour"]
                lines = [
                    f"Location {x['lat']}, {x['lng']} @ {_loc(x['timestamp'])} — {x['lightPhase']}",
                    f"Sun   alt {sun['altitudeDeg']:.2f}°  az {sun['azimuthDeg']:.2f}°",
                    f"      rise {_loc(sun['sunrise'])}  noon {_loc(sun['solarNoon'])}  set {_loc(sun['sunset'])}{'  (' + sun['polar'] + ')' if sun.get('polar') else ''}",
                    f"      civil {_loc(sun['civilDawn'])} → {_loc(sun['civilDusk'])}",
                    f"      golden {_loc(golden['morning']['start'])}–{_loc(golden['morning']['end'])} / {_loc(golden['evening']['start'])}–{_loc(golden['evening']['end'])}",
                    f"Moon  alt {moon['altitudeDeg']:.2f}°  az {moon['azimuthDeg']:.2f}°  {moon['phaseName']} {moon['illumination'] * 100:.1f}% (age {moon['ageDays']} d)",
                    f"      rise {_loc(moon['moonrise'])}  set {_loc(moon['moonset'])}",
                ]
                return "\n".join(lines)

            _output(e, as_json, pretty_eph)

        elif args.subcommand == "satellites":
            sats = sky.list_satellites(group=args.group, q=args.q, limit=args.limit)

            def pretty_sats(items: List[Any]) -> str:
                return "\n".join(
                    f"{str(s['noradId']).rjust(6)}  {s['name'].ljust(24)} {s['group'].ljust(9)} {s['orbitClass']}  {s['perigeeKm']}×{s['apogeeKm']} km  i={s['inclinationDeg']}°"
                    for s in items
                )

            _output(sats, as_json, pretty_sats)

        elif args.subcommand == "position":
            p = sky.position(args.target, args.time)

            def pretty_pos(x: Any) -> str:
                status = "sunlit" if x["sunlit"] else "eclipsed"
                return f"{x['name']}: {x['lat']}°, {x['lng']}°  alt {x['altitudeKm']} km  v {x['velocityKms']} km/s  {status}  (elements {x['epochAgeDays']} d old)"

            _output(p, as_json, pretty_pos)

        elif args.subcommand == "overhead":
            o = sky.overhead(
                args.lat,
                args.lng,
                args.time,
                min_elevation_deg=args.min_elevation,
                group=args.group,
                limit=args.limit,
            )

            def pretty_over(x: Any) -> str:
                lines = [f"{x['count']} satellite(s) above {x['minElevationDeg']}° at {_loc(x['timestamp'])}"]
                for s in x["satellites"]:
                    status = "sunlit" if s["sunlit"] else "eclipsed"
                    lines.append(
                        f"  {s['name'].ljust(24)} el {s['elevationDeg']:5.1f}°  az {s['azimuthDeg']:5.1f}°  {s['rangeKm']:.0f} km  {status}"
                    )
                return "\n".join(lines)

            _output(o, as_json, pretty_over)

        elif args.subcommand == "passes":
            passes = sky.next_passes(
                args.target,
                args.lat,
                args.lng,
                hours=args.hours,
                start=args.time,
                min_elevation_deg=args.min_elevation,
            )

            def pretty_passes(items: List[Any]) -> str:
                if not items:
                    return "no passes in window"
                lines = []
                for q in items:
                    vis = "  VISIBLE" if q.get("visible") else ""
                    lines.append(
                        f"{_loc(q['aos'])} → {_loc(q['los'])}  max {q['maxElevationDeg']:.1f}° at {_loc(q['tca'])}  az {q['aosAzimuthDeg']:.0f}°→{q['losAzimuthDeg']:.0f}°{vis}"
                    )
                return "\n".join(lines)

            _output(passes, as_json, pretty_passes)

        elif args.subcommand == "space-weather":
            sw = sky.space_weather(lat=args.lat, lng=args.lng, live=args.live)

            def pretty_sw(x: Any) -> str:
                kp_info = x["kp"]
                wind = x.get("solarWind") or {}
                lines = [
                    f"Kp {kp_info['value']} ({kp_info['gScale']}) @ {_loc(kp_info['time'])} [{x['source']}]  aurora boundary ~{kp_info['auroraBoundaryGeomagLatDeg']}° geomagnetic",
                    f"Solar wind {wind.get('speedKms', '?')} km/s  Bt {wind.get('btNt', '?')} nT  Bz {wind.get('bzNt', '?')} nT",
                ]
                if "aurora" in x:
                    lines.append(
                        f"Aurora at your location: {x['aurora']['likelihood']} (geomagnetic lat {x['aurora']['geomagLat']}°)"
                    )
                return "\n".join(lines)

            _output(sw, as_json, pretty_sw)

        elif args.subcommand == "sources":
            _output(load_sources(), as_json=True)

        return 0
    except Exception as exc:
        sys.stderr.write(f"error: {exc}\n")
        return 1


if __name__ == "__main__":
    sys.exit(main())

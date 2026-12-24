// Type declarations for @shadojus/open-sky-telemetry
export type Timestamp = number | string | Date | undefined;

export const VERSION: string;
export const ALLOWED_HOSTS: readonly string[];
export const GROUPS: readonly ['stations', 'science', 'weather', 'starlink'];
export const CELESTRAK_GROUPS: readonly string[];
export const LIVE_SOURCES: Readonly<Record<string, readonly string[] | 'by-id'>>;
export const GP_CACHE_MS: number;
export const SPACE_WEATHER_CACHE_MS: number;
export const SEED_PATH: string;
export const SOURCES_PATH: string;
export const WORLD_SATELLITES_PATH: string;
export const UPSTREAM: Readonly<{ celestrakGp(group: string): string; celestrakGpById(noradId: number): string; kp: string; windSpeed: string; windMag: string }>;
export const RAD: number;
export const DEG: number;
export const AU_KM: number;
export const EARTH_RADIUS_KM: number;
export const MU_KM3_S2: number;
export const RE_KM: number;
export const J2: number;
export const WGS84_A: number;
export const WGS84_F: number;
export const SUN_ALTITUDES: Readonly<{ sunrise: number; civil: number; nautical: number; astronomical: number; goldenHigh: number; goldenLow: number }>;
export const MOON_PHASE_NAMES: readonly string[];
export const SYNODIC_MONTH_DAYS: number;

export interface LiveMeta { isLive: boolean; fallback: boolean; liveError?: string }

// ---------- Ephemeris ----------
export interface SunPosition {
  altitudeDeg: number; trueAltitudeDeg: number; azimuthDeg: number; hourAngleDeg: number;
  declinationDeg: number; rightAscensionDeg: number; eclipticLongitudeDeg: number; distanceAu: number;
  equationOfTimeMin: number; subsolarLat: number; subsolarLng: number;
}
export interface Window { start: string | null; end: string | null }
export interface SunTimes {
  date: string; sunrise: string | null; solarNoon: string; sunset: string | null; solarNoonAltitudeDeg: number;
  dayLengthMin: number; polar: null | 'polar-night' | 'midnight-sun';
  civilDawn: string | null; civilDusk: string | null; nauticalDawn: string | null; nauticalDusk: string | null;
  astronomicalDawn: string | null; astronomicalDusk: string | null;
  goldenHour: { morning: Window; evening: Window };
  blueHour: { morning: Window; evening: Window };
}
export interface MoonPosition { altitudeDeg: number; trueAltitudeDeg: number; azimuthDeg: number; distanceKm: number; rightAscensionDeg: number; declinationDeg: number; eclipticLongitudeDeg: number; eclipticLatitudeDeg: number }
export interface MoonPhase { phase: number; illumination: number; ageDays: number; phaseName: string; elongationDeg: number; waxing: boolean }
export interface MoonTimes { moonrise: string | null; moonset: string | null; alwaysUp: boolean; alwaysDown: boolean }
export type LightPhase = 'day' | 'golden-hour' | 'civil-twilight' | 'nautical-twilight' | 'astronomical-twilight' | 'night';
export interface Ephemeris { lat: number; lng: number; timestamp: string; lightPhase: LightPhase; sun: SunPosition & SunTimes; moon: MoonPosition & MoonPhase & MoonTimes }
export interface Terminator { subsolar: { lat: number; lng: number }; altitudeDeg: number; nightPole: 'north' | 'south'; points: [number, number][] }

/** ms, Date, ISO-8601 string or numeric string; numbers below 1e11 are read as unix seconds. Missing = now. */
export function toMillis(t?: Timestamp): number;
export function julianCenturies(ms: number): number;
export function solarCoordinates(ms: number): { eclipticLongitudeDeg: number; declinationDeg: number; rightAscensionDeg: number; distanceAu: number; obliquityDeg: number; equationOfTimeMin: number };
export function lunarCoordinates(ms: number): { eclipticLongitudeDeg: number; eclipticLatitudeDeg: number; parallaxDeg: number; distanceKm: number; rightAscensionDeg: number; declinationDeg: number };
export function refractionDeg(altDeg: number): number;
export function equatorialToHorizontal(raDeg: number, decDeg: number, lat: number, lng: number, ms: number): { altitudeDeg: number; azimuthDeg: number; hourAngleDeg: number };
export function julianDate(ms: number): number;
export function gmstDeg(ms: number): number;
export function sunPosition(lat: number, lng: number, timestamp?: Timestamp): SunPosition;
export function sunTimes(lat: number, lng: number, timestamp?: Timestamp): SunTimes;
export function moonPosition(lat: number, lng: number, timestamp?: Timestamp): MoonPosition;
export function moonPhase(timestamp?: Timestamp): MoonPhase;
export function moonTimes(lat: number, lng: number, timestamp?: Timestamp): MoonTimes;
export function phaseName(phase: number): string;
export function subsolarPoint(timestamp?: Timestamp): { lat: number; lng: number };
export function terminator(timestamp?: Timestamp, opts?: { steps?: number; altitudeDeg?: number }): Terminator;
export function ephemeris(lat: number, lng: number, timestamp?: Timestamp): Ephemeris;

// ---------- Orbit ----------
export interface OMM {
  OBJECT_NAME?: string; OBJECT_ID?: string | null; EPOCH: string; MEAN_MOTION: number; ECCENTRICITY: number; INCLINATION: number;
  RA_OF_ASC_NODE: number; ARG_OF_PERICENTER: number; MEAN_ANOMALY: number; NORAD_CAT_ID: number;
  BSTAR?: number; MEAN_MOTION_DOT?: number; MEAN_MOTION_DDOT?: number; [k: string]: unknown;
}
export interface Elements {
  noradId: number; name: string; intlDesignator: string | null; epochMs: number; epoch: string;
  meanMotionRevPerDay: number; eccentricity: number; inclinationDeg: number; raanDeg: number; argPerigeeDeg: number; meanAnomalyDeg: number;
  bstar: number; meanMotionDot: number; semiMajorAxisKm: number; periodMin: number; perigeeKm: number; apogeeKm: number;
}
export type ElementSource = Elements | OMM | { line1: string; line2: string; name?: string };
export interface SatellitePosition { noradId: number; name: string; timestamp: string; lat: number; lng: number; altitudeKm: number; velocityKms: number; sunlit: boolean; epochAgeDays: number; eci: { x: number; y: number; z: number } }
export interface LookAngles { noradId: number; name: string; timestamp: string; azimuthDeg: number; elevationDeg: number; rangeKm: number; sunlit: boolean; lat: number; lng: number; altitudeKm: number; velocityKms: number }
export interface Pass {
  noradId: number; name: string; aos: string; tca: string; los: string; durationSec: number; maxElevationDeg: number;
  aosAzimuthDeg: number; tcaAzimuthDeg: number; losAzimuthDeg: number; tcaRangeKm?: number; sunlit?: boolean; visible: boolean; continuous?: boolean;
}
export interface PassOptions { hours?: number; start?: Timestamp; minElevationDeg?: number; heightM?: number; stepSec?: number }

export function parseTLE(line1: string, line2: string, name?: string): Elements;
export function parseTLEText(text: string): Elements[];
export function decodeCatalogNumber(field: string): number;
export function normalizeElements(omm: OMM): Elements;
export function toElements(src: ElementSource): Elements;
export function classifyOrbit(el: Elements): 'LEO' | 'MEO' | 'GEO' | 'HEO';
export function satellitePosition(src: ElementSource, timestamp?: Timestamp): SatellitePosition;
export function lookAngles(src: ElementSource, lat: number, lng: number, timestamp?: Timestamp, opts?: { heightM?: number }): LookAngles;
export function groundTrack(src: ElementSource, opts?: { start?: Timestamp; minutes?: number; stepSec?: number }): { timestamp: string; lat: number; lng: number; altitudeKm: number; sunlit: boolean }[];
export function nextPasses(src: ElementSource, lat: number, lng: number, opts?: PassOptions): Pass[];
export function isSunlit(posEci: { x: number; y: number; z: number }, ms: number): boolean;
export interface Vec3 { x: number; y: number; z: number }
export function propagateEci(src: ElementSource, timestamp?: Timestamp): { elements: Elements; ms: number; position: Vec3; velocity: Vec3 };
export function eciToEcef(p: Vec3, ms: number): Vec3;
export function ecefToGeodetic(p: Vec3): { lat: number; lng: number; altitudeKm: number };
export function geodeticToEcef(lat: number, lng: number, heightM?: number): Vec3;
export function sunEci(ms: number): Vec3;

// ---------- Space weather ----------
export interface KpRow { time: string; kp: number }
export interface SolarWind { time: string | null; speedKms: number | null; btNt: number | null; bzNt: number | null; densityPcm3?: number | null; temperatureK?: number | null }
export type GScale = 'G0' | 'G1' | 'G2' | 'G3' | 'G4' | 'G5';
export interface AuroraVisibility { kp: number; gScale: GScale; geomagLat: number; hemisphere: 'north' | 'south'; boundaryGeomagLatDeg: number; viewLineGeomagLatDeg: number; likelihood: 'polar-cap' | 'overhead' | 'horizon' | 'unlikely'; marginDeg: number }
export const GEOMAG_POLE: Readonly<{ lat: number; lng: number }>;
export function parseKpRows(rows: unknown[]): KpRow[];
export function parseSolarWindSummary(speed: unknown, mag: unknown): SolarWind;
export function kpToGScale(kp: number): GScale;
export function auroraBoundaryLatitude(kp: number): number;
export function geomagneticCoordinates(lat: number, lng: number): { geomagLat: number; geomagLng: number };
export function geomagneticToGeographic(mlat: number, mlng: number): { lat: number; lng: number };
export function auroraVisibility(lat: number, lng: number, kp: number): AuroraVisibility;
export function auroraOval(kp: number, opts?: { steps?: number }): { kp: number; boundaryGeomagLatDeg: number; north: [number, number][]; south: [number, number][] };

// ---------- Live adapters ----------
export interface FetchOptions { fetchImpl?: typeof fetch; timeoutMs?: number; maxBytes?: number }
export function assertAllowedUrl(url: string): string;
export function fetchJson(url: string, opts?: FetchOptions): Promise<unknown>;
export function fetchCelesTrakGP(group?: string, opts?: FetchOptions): Promise<OMM[]>;
export function fetchCelesTrakById(noradId: number, opts?: FetchOptions): Promise<OMM[]>;
export function fetchKpIndex(opts?: FetchOptions): Promise<KpRow[]>;
export function fetchSolarWind(opts?: FetchOptions): Promise<SolarWind>;
export function loadSeed(): Seed;
export function loadSources(): Record<string, unknown>;
export interface WorldCatalog { source: string; builtAt: string; groups: string[]; groupCounts: Record<string, number>; count: number; satellites: (Seed['satellites'][number] & { groups?: string[]; roleDe?: string; roleEn?: string })[] }
/** Larger bundled catalogue (about 530 objects). Use it with `new SkyTelemetry({ catalog: 'world' })`. */
export function loadWorldSatellites(): WorldCatalog;

export interface Seed {
  generatedAt: string; note?: string;
  satellites: { noradId: number; name: string; group: string; orbitClass?: string; sourceId?: string; omm: OMM }[];
  spaceWeather: { sourceIds: string[]; kp: { time: string; value: number; gScale: GScale; auroraBoundaryGeomagLatDeg: number }; kpSeries: KpRow[]; solarWind: SolarWind };
}
export interface SatelliteSummary { noradId: number; name: string; group: string; orbitClass: string; intlDesignator: string | null; epoch: string; inclinationDeg: number; eccentricity: number; periodMin: number; perigeeKm: number; apogeeKm: number; sourceId: string }
export interface SpaceWeather extends LiveMeta { source: 'seed' | 'live'; kp: Seed['spaceWeather']['kp']; kpMax24h: number; kpSeries: KpRow[]; solarWind: SolarWind; attribution: string; aurora?: AuroraVisibility }
export interface OverheadResult extends LiveMeta { lat: number; lng: number; timestamp: string; minElevationDeg: number; count: number; satellites: (LookAngles & { group: string; orbitClass: string })[] }

export class SkyTelemetry {
  /** `cacheMs`: how long live orbital elements are kept (default 2 h, as CelesTrak asks); space weather is kept at most 5 min. */
  constructor(opts?: { seed?: Seed; catalog?: 'seed' | 'world'; fetchImpl?: typeof fetch; cacheMs?: number });
  readonly catalog: 'seed' | 'world';
  /** Refresh one CelesTrak group by its CelesTrak name. */
  ensureLive(group?: string): Promise<LiveMeta>;
  /** Refresh the elements behind one catalogue group, or behind all of them. */
  ensureLiveFor(group?: string): Promise<LiveMeta>;
  listSatellites(opts?: { group?: string; q?: string; limit?: number; live?: false }): SatelliteSummary[] & LiveMeta;
  listSatellites(opts: { group?: string; q?: string; limit?: number; live: true }): Promise<SatelliteSummary[] & LiveMeta>;
  getSatellite(id: string | number): SatelliteSummary & { omm: OMM };
  position(id: string | number, timestamp?: Timestamp, opts?: { live?: false }): SatellitePosition & { group: string } & LiveMeta;
  position(id: string | number, timestamp: Timestamp, opts: { live: true }): Promise<SatellitePosition & { group: string } & LiveMeta>;
  look(id: string | number, lat: number, lng: number, opts?: { timestamp?: Timestamp; heightM?: number }): LookAngles;
  groundTrack(id: string | number, opts?: { start?: Timestamp; minutes?: number; stepSec?: number }): ReturnType<typeof groundTrack>;
  overhead(lat: number, lng: number, opts?: { timestamp?: Timestamp; minElevationDeg?: number; group?: string; limit?: number; heightM?: number; live?: false }): OverheadResult;
  overhead(lat: number, lng: number, opts: { timestamp?: Timestamp; minElevationDeg?: number; group?: string; limit?: number; heightM?: number; live: true }): Promise<OverheadResult>;
  nextPasses(id: string | number, lat: number, lng: number, opts?: PassOptions & { live?: false }): Pass[] & LiveMeta;
  nextPasses(id: string | number, lat: number, lng: number, opts: PassOptions & { live: true }): Promise<Pass[] & LiveMeta>;
  ephemeris(lat: number, lng: number, timestamp?: Timestamp): Ephemeris;
  spaceWeather(opts?: { lat?: number; lng?: number; live?: boolean }): Promise<SpaceWeather>;
  auroraOval(kp: number): ReturnType<typeof auroraOval>;
  refreshFromCelesTrak(group?: string, opts?: { as?: string }): Promise<{ group: string; updated: number; cached: boolean }>;
  addTLE(text: string, group?: string): number;
  sources(): Record<string, unknown>;
  health(): { status: 'ok'; version: string; catalog: 'seed' | 'world'; satellites: number; seedGeneratedAt: string; oldestElementAgeDays: number | null; newestElementAgeDays: number | null };
}

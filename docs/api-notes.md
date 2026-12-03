# API notes (stage 0)

Verified with live requests on **2026-11-30** from the build environment (curl and headless Chromium
loading the app from another origin), at the neutral point 32.0853, 34.7818 (central Tel Aviv).
Real responses are saved in `fixtures/real/` and covered by `tests/real.test.mjs`. The synthetic
fixtures in `fixtures/` (top level) stay for deterministic logic tests.

Anyone can repeat the browser checks: Settings tab → "בדיקת היתכנות" → "הרץ בדיקה".

## Hosts and CORS

| Purpose | Host | Path | CORS | Verified |
| --- | --- | --- | --- | --- |
| Deterministic forecast | `api.open-meteo.com` | `/v1/forecast` | `Access-Control-Allow-Origin: *` | yes |
| Ensemble | `ensemble-api.open-meteo.com` | `/v1/ensemble` | `*` | yes |
| Previous runs | `previous-runs-api.open-meteo.com` | `/v1/forecast` | `*` | yes |
| ERA5 reference | `archive-api.open-meteo.com` | `/v1/archive` | `*` | yes |
| Geocoding (not used yet) | `geocoding-api.open-meteo.com` | `/v1/search` | `*` | yes |
| IMS Envista | `api.ims.gov.il` | `/v1/envista/...` | **none**, on GET and on preflight | yes |
| Commercial key | `customer-<host>` + `&apikey=` | same | not tested (no key) | no |

Open-Meteo also exposes `x-ratelimit-*` and `retry-after` headers to the browser.

**IMS cannot be called from a browser.** Without a token it answers `401 {"Message":"Authorization
has been denied for this request."}`, and no response carries `Access-Control-Allow-Origin`, so the
browser blocks it either way. Station verification would need a stateless proxy (e.g. a Cloudflare Worker). **Decision (2026-11-30): no proxy.**
The IMS code paths stay behind `IMS_ENABLED = false` in `js/config.js`, and the token field is hidden.
Verification uses ERA5, a weak reference (a ~30 km grid, not a point measurement) that is unsuitable for fog or visibility.

**Dropped connections.** About one in three heavy previous-runs requests (`past_days=30`) was cut off
after ~12 s with no response. A browser reports this as a CORS error. `request()` retries network
errors twice (1.5 s, 3 s), after which all 12 models came through in the live run.

## Model IDs (all accepted)

Deterministic, one request per model, `forecast_days=16`. "Until" is the last non-null hour from the
2026-11-30 05:00 UTC run. "All null" lists variables the API accepts but returns empty at this point:

| ID | Until | All null |
| --- | --- | --- |
| `ecmwf_ifs` | +14.5 d | freezing_level_height |
| `ecmwf_ifs025` | +14.5 d | visibility, freezing_level_height |
| `ecmwf_aifs025_single` | +15 d | visibility, wind_gusts_10m, freezing_level_height, cape, precipitation_probability |
| `icon_seamless` | +7 d | – |
| `icon_global` | +7 d | visibility |
| `gfs_seamless`, `gfs_global` | +15.6 d | – |
| `ukmo_seamless` | +6.4 d | freezing_level_height |
| `gem_seamless` | +9.4 d | visibility, freezing_level_height |
| `jma_seamless` | +10.6 d | visibility, wind_gusts_10m, freezing_level_height, cape, shortwave_radiation, precipitation_probability |
| `meteofrance_seamless` | +4.1 d | visibility, freezing_level_height, precipitation_probability |
| `cma_grapes_global` | +4.2 d | freezing_level_height, precipitation_probability |
| `bom_access_global` | – | everything (no coverage here; skipped by the coverage check) |

Ensemble (aliases in the same row return identical data):

| Model | IDs | Members incl. control | Until | Native step |
| --- | --- | --- | --- | --- |
| ICON EPS | `dwd_icon_seamless_eps` = `icon_seamless_eps` = `icon_seamless`; `icon_global` (no gusts) | 40 | +7 d | 1 h early, coarser later |
| GEFS 0.25° | `ncep_gefs025` = `gfs025` | 31 | +10 d | 3 h |
| GEFS seamless | `gfs_seamless` | 31 | +15 d | 3 h |
| IFS ENS 0.25° | `ecmwf_ifs025_ensemble` = `ecmwf_ifs025` | 51 | +14.5 d | 3 h, then 6 h |
| AIFS ENS 0.25° | `ecmwf_aifs025_ensemble` = `ecmwf_aifs025` | 51 | +15 d | 6 h |
| GEM ENS | `gem_global_ensemble` = `gem_global` | 21 | +15 d | 3 h |
| MOGREPS-G | `ukmo_global_ensemble_20km` | 18 | +10 d | 3 h |
| ACCESS-GE | `bom_access_global_ensemble` | – | – | no coverage here |

`cloud_cover_low` is null in every ensemble, and `visibility` is null except in GEFS.

## Column names (verified)

- Single-model request: bare names (`temperature_2m`), assigned to the requested model by the parser.
- Ensemble: control `temperature_2m`, members `temperature_2m_member01` … `_member50`.
- Previous runs: `temperature_2m_previous_day1` …; the bare name is lead 0.
- Errors are HTTP 400 `{"error":true,"reason":"Invalid value: Cannot initialize MultiDomains from invalid String value <id>"}`
  for a bad model, and `... from invalid String value <variable>` for a bad variable. There is no `for key`
  suffix. `fetchModel` drops the variable and retries, or marks the model ID invalid.
- CSV import (Open-Meteo layout with metadata rows and units in the header) is supported; its format
  was not re-checked live.

## Time steps and precipitation (verified)

Every API returns an **hourly axis with no nulls**, including 3 h and 6 h ensembles. Each step's
precipitation is **spread evenly over its hours**: GEFS shows runs like `0.3, 0.3, 0.3`. These are per-hour
shares, not a repeated step total: 10-day ensemble totals match the hourly deterministic models
(IFS 212.7 mm deterministic vs 213.4 mm ensemble control; GFS 122.8 vs 135.1). So:

- Window sums (3 h, 24 h, cumulative) are correct as they are.
- A single-hour probability in a 3 h / 6 h model is the step's probability repeated, not hourly
  information. The app estimates the native step from runs of equal positive values (`estimateStep`)
  and warns when it is above 1 h.
- Gap-based step detection (`stepOf`) always finds 1 h on these responses. It remains for imported
  files that leave nulls between steps.

Temperature is treated as instantaneous at the hour, and precipitation as the sum of the preceding hour.

## IMS Envista (structure still unverified)

There is no token, so only the 401 response is verified. Assumed structure:
- `GET /v1/envista/stations` → `[{stationId, name, active, location:{latitude, longitude}, monitors:[{channelId, name}]}]`
- `GET /v1/envista/stations/{id}/data?from=YYYY/MM/DD&to=YYYY/MM/DD` → `{data:[{datetime, channels:[{name, value, status, valid}]}]}`
- Header `Authorization: ApiToken <token>`. Channels `TD` (°C) and `Rain` (mm / 10 min).

## Other notes

- ICON visibility is ignored from 2026-11-30 (DWD notice). On that day `icon_seamless` still returned
  visibility while `icon_global` returned nulls.
- Free tier: 600/min, 5,000/h, 10,000/day, non-commercial. A full refresh with the default selection
  costs 17 calls (13 deterministic + 4 ensemble). Verification costs 13 (12 models + ERA5), or about 16 with IMS.
- First live verification (last 30 days, lead day 1, against ERA5): MAE of temperature was 0.7° for
  IFS HRES, 0.8° for ICON Seamless and Météo-France, 1.8° for GFS and 2.8° for GEM. This is one
  point and one month, against a weak reference, so it is no general ranking.

## RainViewer radar (verified 2026-11-30)

- `GET https://api.rainviewer.com/public/weather-maps.json` → `{host, radar:{past:[{time, path}], nowcast:[]}}`, `Access-Control-Allow-Origin: *`.
  It lists 13 past frames, 10 minutes apart (2 hours). `nowcast` is empty: there is no forecast on the free tier.
- Tiles: `{host}{path}/256/{z}/{x}/{y}/2/1_1.png`, with `Access-Control-Allow-Origin: *`, so canvas pixels are readable.
  Zoom 8 returns a "Zoom Level Not Supported" image, so the app offers zoom 5–7.
- Coverage: `{host}/v2/coverage/0/256/{z}/{x}/{y}/0/0_0.png`. Opaque means no coverage. Israel is covered from
  Haifa to Eilat by one radar circle; Cyprus and Turkey are covered as well.
- Privacy: requests carry only tile coordinates (at zoom 7 a tile is ~260 km), never the point.
- Motion: echo masks on a ~4 km grid. Cells that show echo in ≥ 90% of frames are dropped as clutter, then the
  best shift is found over 60-minute frame pairs (three pairs, weighted by match score). Browser test: a synthetic blob
  moving east at 40 km/h is reported as east, 30–50 km/h, at zoom 5–7. On 2026-11-30 the real echoes over Cyprus
  overlapped almost completely over 2 h (rain developing in place), and the app reported "barely moving". The
  ECMWF 700 hPa wind there was ~15 km/h from the south, so a slow northward drift is plausible. This was not
  verified on a fast-moving real system.
- History: the free tier serves only the frames listed by `weather-maps.json` (the last 2 h). The legacy
  timestamp tile path (`/v2/radar/{unix time}/...`) returns **410 Gone** even for 30 minutes ago (checked 2026-11-30),
  so earlier days cannot be shown.

## Basemap (not verified live)

The radar map uses Leaflet 1.9.4 (vendored in `vendor/leaflet`, BSD-2-Clause) with keyless OpenStreetMap tiles
(`tile.openstreetmap.org`, local names: Hebrew in Israel), drawn greyscale (inverted in dark mode). If four tiles fail
before any loads, it switches to the OSM Humanitarian style (`{a-c}.tile.openstreetmap.fr/hot`). CARTO basemaps were
dropped after the user reported they now ask for an API key. Tiles send the page origin as Referer (OSM tile policy).
Neither host was reachable from the build environment, so only mocked tiles were tested; a browser test covers the fallback.

## Quota and duplicates (2026-11-30)

- The free quota is per IP address: `X-RateLimit-Limit: 10000`, `X-RateLimit-Window: 86400`. Heavy requests count as
  several calls, and every ensemble member adds variables. The real cost of each request is in `x-ratelimit-cost`,
  which is exposed to browsers; the app sums it per refresh and per accuracy check (settings → models). The build
  environment exhausted its own daily quota during testing (`429`, `Retry-After` ≈ 16 h); users have their own IP quota.
- Duplicates removed from the model list (identical or near-identical over most of the world):
  `gfs_global` = `gfs_seamless` (mean |diff| 0.0 °C over 5 days), `icon_seamless` = `icon_eu` over Israel, and
  `ukmo_seamless` / `meteofrance_seamless` equal their global/European variants. `ecmwf_ifs025` (0.88 °C from
  `ecmwf_ifs`, same model) was dropped too. `metno/knmi/dmi_seamless` return ECMWF IFS outside Europe.
  `gfs_graphcast025` and `kma_seamless` are accepted IDs but returned no values at this point.

## Blending

- Each model family (deterministic + its ensemble, e.g. IFS HRES + IFS ENS) has weight 1, split over its members.
- Per lead day 1–3, `evaluateBlend` fits inverse-MSE weights on the first 2/3 of the 30-day window and keeps them only
  if they beat equal weights on the last 1/3 (MAE). Hourly bias correction per model follows the same rule.
- The displayed range is the blend's q10–q90 error at that lead (obs ≈ blend − error), widened to the weighted
  ensemble p10–p90 when that is wider. Its coverage on the test third is shown (target 80%).
- Rain: ensemble members are weighted by their family's Brier score at 1 mm (lead 1), only with ≥ 5 rain hours.
- Reference is ERA5 (~30 km). The weights learn to match ERA5 at the point, not a station.

## Fog (heuristic, not calibrated)

Per deterministic model and hour, `fogFeatures` + `fogProb` combine, in a logistic score: dew-point depression and
humidity, 10 m wind, a direct signal (code 45/48 or visibility < 1 km), the inversion T925 − T2m, the Fog Stability
Index FSI = 4·T − 2·(T850 + Td) + W850[kt] (low = risk, risk scaled from 55 down to 31), clear-sky night (mid+high
cloud < 30%), rain ≥ 1 mm in the last 24 h, and the depression shrinking over 3 h. Coefficients are set from the
literature's qualitative guidance so that a saturated calm clear night under an inversion gives ~95%, saturation alone
~20% and a dry clear night ~5%. `fogTiming` lets each hour borrow 75% / 50% of its neighbours' value (models start fog
late and clear it early). Ensembles add the weighted share of members saturating with light wind (or code 45/48).
Shown value = 30% models + 70% ensemble (was 60/40; changed 2026-12-03 after the site showed 64% during real fog). Not verified against fog observations (no airport near the user's points).
The 925/850 hPa variables add three variables to each deterministic request.

## Radar as its own feature (2026-12-02)

The radar tab works with no location: map, frames and animation load on their own. It keeps its own point, set by the
map's locate button (browser geolocation) or a long press (Leaflet `contextmenu`); the forecast location only seeds it
until the user picks one, and the radar never changes the forecast. With a point it computes nearest rain and motion
from the frames, and fetches the 700 hPa wind for the point from Open-Meteo (`wind_speed_700hPa`,
`wind_direction_700hPa`, one day, default model; one light request). The arrow is the radar motion when ≥ 5 km/h,
otherwise the cloud-level wind (dashed) when ≥ 10 km/h. Loading is wrapped so a failed step shows a message and a retry
instead of leaving the tab stuck.

## Fog the models draw as rain (2026-12-02)

User report: fog for hours, no rain and no drizzle, while the site showed 80–90% rain (models: steady 0.3–0.5 mm/h).
- Each member/model hour is classed `none` / `drizzle` (model codes 51–57, or < 0.3 mm/h in saturated calm air) /
  `rain`; rain probabilities and window totals count only `rain`. Drizzle adds a fog signal.
- Radar "now" at the forecast point (`radarEvidenceAt`, clutter-filtered echoes): rain overhead, nearest rain in the
  sector it comes from (radar motion, else 700 hPa wind, else 30 km/h). `radarWeight` = 1 for 2 h, fading to 0 at 6 h,
  and 0 once upwind rain could arrive or when it rains overhead. In that window, very light model precipitation
  (< 0.5 mm/h) counts toward rain only by (1 − weight), and toward fog by weight when RH ≥ 90%.

## Fog formulas from the literature (2026-12-02)

The papers' hosts (mdpi, pmc, ametsoc, wur) are not reachable from the build environment, so constants come from the
NOAA Unified Post Processor source (github.com/NOAA-EMC/UPP, `sorc/ncep_post.fd/CALVIS.f`, `CALVIS_GSD.f`, `CLDRAD.f`)
and from search snippets cross-checked between sources:
- Extinction (UPP CALVIS; Kunkel 1984 cloud water, Stoelinga & Warner 1999 rain): beta = 144.7·C^0.88 (cloud water),
  2.24·C^0.75 (rain), C in g/m³, vis = 3.912/beta km (GSD variant: 3.0/beta). Light rain alone leaves 15–25 km, so a
  model visibility < 1 km with light precipitation is classed as fog, not rain (`classifyPrecip`).
- UPP's clear-air RH visibility, 90·exp(−2.5·q) with q = clamp(RH/100 − 0.15, 0, 0.8), never goes below ~12 km:
  RH alone does not diagnose fog there. Fog comes from cloud water at the surface; `CLDRAD.f` treats cloud at the
  lowest level as fog. Here: cloud cover at the pressure level just above ground (1000/975/950/925 hPa, chosen from
  elevation and MSLP), weight 2 in the fog score. Checked live 2026-12-02 (neutral point, 24 h): cloud_cover_1000hPa
  returns values for AIFS, ICON, GFS, UKMO, Météo-France, GEM, JMA and CMA, but not ECMWF IFS HRES (which has
  visibility instead); 975 hPa is missing for AIFS, Météo-France, GEM and JMA, 950 hPa for AIFS and JMA. When the first
  level above ground is missing, the next one up is used.
- The build environment's egress IPs are shared and rotate: some requests get `429 Daily API request limit exceeded`
  while the next one succeeds. That is not the app's or the user's quota.
- Gultepe et al. (2006/2009) RH fit: Vis[km] = −41.5·ln(RH) + 192.3 (RH > 30%), ~1.2 km at 100%: used as the graded
  humidity term (0 at ~90%, ~1 at 100%).
- Holtslag et al. (2010): FSI has reasonable skill; < 31 high, 31–55 moderate, > 55 low (one version says 51).
  Matches the FSI scaling already used.
- Zhou & Du (2010): multi-rule fog diagnosis tripled ETS over visibility-only (0.063 → 0.192), ensemble 0.225. Their
  rules rely on liquid water and cloud base, which Open-Meteo does not provide; exact thresholds not verified.
- Models that output visibility count double in the fog average (they diagnose fog from cloud water directly).
- 2026-12-02 evening, user report: rain falling at their point (north, hilly) while RainViewer showed no echo nearby,
  although RainViewer's coverage map marks the whole north as covered. Likely beam overshoot of low-cloud rain far from
  the radar and behind terrain. So the radar-dry rule now applies only where models have RH ≥ 95% (fog plausible),
  and the radar tab notes that it can miss rain from low clouds.

## Last search and offline (2026-12-03)

- The last location, its fetched forecast and the accuracy-check summary are kept in localStorage (`lastForecast`;
  ensembles dropped if storage is full). On by default at the user's request; settings can turn it off and wipe it.
  On the next visit it is shown at once (summary from the current hour); if older than 30 minutes and online, it is
  refreshed. A refresh fetches into new maps and swaps only on success, so a failed refresh keeps the data on screen.
- `sw.js` keeps the app shell: same-origin GETs are network-first with the copy kept, served from cache when offline.
  APIs and tiles are not cached by it. After one online visit the site opens with no connection.

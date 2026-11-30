# API notes (stage 0)

Status on 2026-11-30: **nothing in this file was verified with a live request.** The build
environment's network proxy refused every host below (`CONNECT tunnel failed, response 403`),
and the request to allow them was declined, so per the spec this was reported and not bypassed.
Everything marked "assumed" comes from Open-Meteo / IMS documentation or source as remembered,
and the tests run on synthetic fixtures shaped by these assumptions.

To verify from a phone: open the site, Settings tab, "בדיקת היתכנות" → "הרץ בדיקה". It calls each
API from the browser at a neutral point (central Tel Aviv) and shows HTTP status, whether CORS let
the response through, and the returned columns. "העתק דוח" copies a redacted report to paste here.

## Hosts

| Purpose | Host | Path | CORS | Verified |
| --- | --- | --- | --- | --- |
| Deterministic forecast | `api.open-meteo.com` | `/v1/forecast` | assumed open | no |
| Ensemble | `ensemble-api.open-meteo.com` | `/v1/ensemble` | assumed open | no |
| Previous runs | `previous-runs-api.open-meteo.com` | `/v1/forecast` | assumed open | no |
| ERA5 fallback reference | `archive-api.open-meteo.com` | `/v1/archive` | assumed open | no |
| IMS stations | `api.ims.gov.il` | `/v1/envista/stations`, `/stations/{id}/data?from=YYYY/MM/DD&to=YYYY/MM/DD` | unknown, likely closed | no |
| Commercial key | `customer-<host>` + `&apikey=` | same | assumed open | no |

If IMS blocks CORS, the in-app check will show "חסום או שגיאת רשת". The spec's fallback is a stateless
proxy (e.g. a Cloudflare Worker) that forwards the request and the client-sent token without storing
anything. It is **not built**; it needs the owner's decision (see the report).

## Model IDs

The app does not trust this list. Each refresh sends one request per model; a 400 whose reason is
`invalid String value <id> for key models` marks the ID invalid (remembered in `localStorage`, no
location data), and a response whose `temperature_2m` is all null marks "no coverage" for this
location (memory only). Ensemble entries carry several candidate spellings; the first that works is kept.

Deterministic candidates: `ecmwf_ifs`, `ecmwf_ifs025`, `ecmwf_aifs025_single`, `icon_seamless`,
`icon_global`, `gfs_seamless`, `gfs_global`, `ukmo_seamless`, `gem_seamless`, `jma_seamless`,
`meteofrance_seamless`, `cma_grapes_global`, `bom_access_global`.

Ensemble candidates (first working wins):
- ICON EPS: `dwd_icon_seamless_eps` (cited in the spec as seen on the Ensemble page), `icon_seamless_eps`, `icon_seamless`, `icon_global`
- GFS: `ncep_gefs025`, `gfs025`, `gfs_seamless`
- IFS: `ecmwf_ifs025_ensemble`, `ecmwf_ifs025`
- AIFS: `ecmwf_aifs025_ensemble`, `ecmwf_aifs025`
- optional: `gem_global_ensemble`/`gem_global`, `ukmo_global_ensemble_20km`, `bom_access_global_ensemble`

## Column names (assumed)

- Single-model request: bare variable names (`temperature_2m`). The parser assigns them to the requested model.
- Multi-model request: `temperature_2m_<model>` (the app never sends these, but import handles them).
- Ensemble: control `temperature_2m`, members `temperature_2m_member01` … (also with a model suffix).
  A column without `memberNN` is treated as member `00`.
- Previous runs: `temperature_2m_previous_day1` … `_previous_day7`; the bare name is lead 0.
- CSV: metadata lines, blank line, then a header starting with `time`; units in parentheses are stripped.
- `cloud_cover_low/mid/high` are requested; a variable the API rejects (400 `invalid String value X for key hourly`)
  is dropped and the request retried, and the drop is shown in the fetch log.

## Time steps and precipitation

Open-Meteo documents `precipitation` as the sum of the preceding hour. For ensemble models with 3 h
(most) or 6 h (AIFS) native steps it is **unverified** whether the hourly series carries per-hour
values spread over the step, a step sum at step hours with nulls between, or interpolated values.
The app detects the step from the gap between non-null values (`stepHours`), warns whenever it is
above 1 h, and prefers 3 h and 24 h window sums for rain probability, which are right under the
first two interpretations. If the in-app check shows duplicated step sums, window sums would overcount.

Temperature is treated as instantaneous at the hour. IMS 10-minute records are mapped to the nearest
hour for temperature and summed over the preceding hour for rain, both in UTC.

## IMS Envista (assumed structure)

- `GET /v1/envista/stations` → `[{stationId, name, active, location:{latitude, longitude}, monitors:[{channelId, name, units}]}]`
- `GET /v1/envista/stations/{id}/data?from=YYYY/MM/DD&to=YYYY/MM/DD` → `{stationId, data:[{datetime, channels:[{id, name, value, status, valid}]}]}`
- Header `Authorization: ApiToken <token>`.
- Channel names used: `TD` (temperature °C), `Rain` (mm per 10 min). Unverified. Station altitude is
  read if present; if not, nearest stations are ranked by distance only.

## Other notes

- ICON visibility is ignored from 2026-11-30 (DWD notice). Fog uses code 45/48, dew-point spread,
  humidity, wind and low cloud from the other models.
- 15-minute data outside central Europe and North America is interpolated; the app does not request it.
- Free tier: 600/min, 5,000/h, 10,000/day, non-commercial. A full refresh with all models selected
  costs about 17 calls; verification about 13–16 more. The cost is shown before each action. 429 backs off (Retry-After or 2/4/8 s).

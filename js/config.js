// Model IDs verified with live requests on 2026-11-30 (see docs/api-notes.md): every ID below was
// accepted by the API. bom_access_global and bom_access_global_ensemble return all-null data for the
// eastern Mediterranean, so the coverage check skips them there; they may cover other regions.
// The app still re-checks each ID: a rejected ID costs one call and is then skipped.

// One entry per independent model. Left out because they duplicate another entry over most of the world
// (checked 2026-11-30 at the neutral point): gfs_global (= gfs_seamless outside the US), icon_global
// (icon_seamless already uses ICON-EU/D2 where they exist), ecmwf_ifs025 (same IFS run as ecmwf_ifs, coarser),
// metno/knmi/dmi_seamless (= ECMWF outside Europe).
// `family` groups a deterministic model with its ensemble, so one model never counts twice in the blend.
export const FORECAST_MODELS = [
  { id: 'ecmwf_ifs', label: 'ECMWF IFS 9 km', family: 'ifs' },
  { id: 'ecmwf_aifs025_single', label: 'ECMWF AIFS (AI)', family: 'aifs' },
  { id: 'icon_seamless', label: 'DWD ICON', family: 'icon' },
  { id: 'gfs_seamless', label: 'NCEP GFS', family: 'gfs' },
  { id: 'ukmo_seamless', label: 'UK Met Office', family: 'ukmo' },
  { id: 'meteofrance_seamless', label: 'Météo-France', family: 'mf' },
  { id: 'gem_seamless', label: 'GEM (קנדה)', family: 'gem' },
  { id: 'jma_seamless', label: 'JMA (יפן)', family: 'jma' },
  { id: 'cma_grapes_global', label: 'CMA (סין)', family: 'cma' },
  { id: 'bom_access_global', label: 'BOM (אוסטרליה)', family: 'bom' },
];

// Several accepted spellings per ensemble model (all verified as aliases); the first that works is kept.
export const ENSEMBLE_MODELS = [
  { key: 'ifs_ens', label: 'ECMWF IFS ENS', family: 'ifs', ids: ['ecmwf_ifs025_ensemble', 'ecmwf_ifs025'] },
  { key: 'aifs_ens', label: 'ECMWF AIFS ENS', family: 'aifs', ids: ['ecmwf_aifs025_ensemble', 'ecmwf_aifs025'] },
  { key: 'icon_eps', label: 'DWD ICON EPS', family: 'icon', ids: ['dwd_icon_seamless_eps', 'icon_seamless_eps', 'icon_seamless', 'icon_global'] },
  { key: 'gfs_ens', label: 'NCEP GEFS', family: 'gfs', ids: ['ncep_gefs025', 'gfs025', 'gfs_seamless'] },
  { key: 'gem_ens', label: 'GEM ENS', family: 'gem', ids: ['gem_global_ensemble', 'gem_global'], optional: true },
  { key: 'ukmo_ens', label: 'MOGREPS-G', family: 'ukmo', ids: ['ukmo_global_ensemble_20km'], optional: true },
  { key: 'access_ens', label: 'ACCESS-GE', family: 'bom', ids: ['bom_access_global_ensemble'], optional: true },
];

export const FORECAST_VARS = ['temperature_2m', 'apparent_temperature', 'relative_humidity_2m', 'dew_point_2m', 'precipitation', 'rain', 'snowfall',
  'weather_code', 'cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high', 'visibility', 'wind_speed_10m',
  'wind_direction_10m', 'wind_gusts_10m', 'pressure_msl', 'freezing_level_height', 'cape', 'shortwave_radiation', 'is_day',
  'precipitation_probability',
  // fog: low-level inversion and the Fog Stability Index need the 925/850 hPa levels
  'temperature_925hPa', 'temperature_850hPa', 'wind_speed_850hPa',
  // fog: cloud at the level just above the ground (NOAA UPP treats cloud at the surface as fog); unsupported ones are dropped
  'cloud_cover_1000hPa', 'cloud_cover_975hPa', 'cloud_cover_950hPa', 'cloud_cover_925hPa'];

// Every ensemble member counts as extra variables in Open-Meteo's quota, so only what the app uses:
// cloud_cover_low is null in every ensemble (checked 2026-11-30), gusts and total cloud are not used from ensembles.
export const ENSEMBLE_VARS = ['temperature_2m', 'relative_humidity_2m', 'dew_point_2m', 'precipitation', 'weather_code',
  'visibility', 'wind_speed_10m'];

export const PREV_VARS = ['temperature_2m', 'precipitation'];
export const PREV_LEADS = [1, 2, 3];

// DWD announced that ICON visibility stops after 30 Nov 2026, so it is never used from that date.
export const ICON_VIS_CUTOFF = '2026-11-30';

export const HOSTS = {
  forecast: 'api.open-meteo.com',
  ensemble: 'ensemble-api.open-meteo.com',
  previous: 'previous-runs-api.open-meteo.com',
  archive: 'archive-api.open-meteo.com',
  ims: 'api.ims.gov.il',
};

// IMS sends no CORS headers (verified 2026-11-30), so a browser cannot read it without a proxy.
// The owner decided against a proxy; the IMS code paths stay for a future proxy and are off.
export const IMS_ENABLED = false;

export const RAIN_THRESHOLDS = [0.1, 1, 5];
export const VERIFY_DAYS = 30;

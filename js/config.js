// Model IDs verified with live requests on 2026-11-30 (see docs/api-notes.md): every ID below was
// accepted by the API. bom_access_global and bom_access_global_ensemble return all-null data for the
// eastern Mediterranean, so the coverage check skips them there; they may cover other regions.
// The app still re-checks each ID: a rejected ID costs one call and is then skipped.

export const FORECAST_MODELS = [
  { id: 'ecmwf_ifs', label: 'ECMWF IFS HRES 9 km', prior: 1 },
  { id: 'ecmwf_ifs025', label: 'ECMWF IFS 0.25°', prior: 1 },
  { id: 'ecmwf_aifs025_single', label: 'ECMWF AIFS 0.25°', prior: 1 },
  { id: 'icon_seamless', label: 'DWD ICON Seamless', prior: 1 },
  { id: 'icon_global', label: 'DWD ICON Global', prior: 1 },
  { id: 'gfs_seamless', label: 'NCEP GFS Seamless', prior: 1 },
  { id: 'gfs_global', label: 'NCEP GFS Global', prior: 1 },
  { id: 'ukmo_seamless', label: 'UK Met Office Seamless', prior: 1 },
  { id: 'gem_seamless', label: 'GEM Seamless', prior: 1 },
  { id: 'jma_seamless', label: 'JMA Seamless', prior: 1 },
  { id: 'meteofrance_seamless', label: 'Météo-France Seamless', prior: 1 },
  { id: 'cma_grapes_global', label: 'CMA GRAPES Global', prior: 1 },
  { id: 'bom_access_global', label: 'BOM ACCESS Global', prior: 1 },
];

// Several accepted spellings per ensemble model (all verified as aliases); the first that works is kept.
export const ENSEMBLE_MODELS = [
  { key: 'icon_eps', label: 'DWD ICON EPS', ids: ['dwd_icon_seamless_eps', 'icon_seamless_eps', 'icon_seamless', 'icon_global'] },
  { key: 'gfs_ens', label: 'GFS Ensemble 0.25°', ids: ['ncep_gefs025', 'gfs025', 'gfs_seamless'] },
  { key: 'ifs_ens', label: 'ECMWF IFS 0.25° Ensemble', ids: ['ecmwf_ifs025_ensemble', 'ecmwf_ifs025'] },
  { key: 'aifs_ens', label: 'ECMWF AIFS 0.25° Ensemble', ids: ['ecmwf_aifs025_ensemble', 'ecmwf_aifs025'] },
  { key: 'gem_ens', label: 'GEM Global Ensemble', ids: ['gem_global_ensemble', 'gem_global'], optional: true },
  { key: 'ukmo_ens', label: 'MOGREPS-G', ids: ['ukmo_global_ensemble_20km'], optional: true },
  { key: 'access_ens', label: 'ACCESS-GE', ids: ['bom_access_global_ensemble'], optional: true },
];

export const FORECAST_VARS = ['temperature_2m', 'relative_humidity_2m', 'dew_point_2m', 'precipitation', 'rain', 'snowfall',
  'weather_code', 'cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high', 'visibility', 'wind_speed_10m',
  'wind_direction_10m', 'wind_gusts_10m', 'pressure_msl', 'freezing_level_height', 'cape', 'shortwave_radiation', 'is_day',
  'precipitation_probability'];

export const ENSEMBLE_VARS = ['temperature_2m', 'relative_humidity_2m', 'dew_point_2m', 'precipitation', 'weather_code',
  'visibility', 'cloud_cover', 'cloud_cover_low', 'wind_speed_10m', 'wind_gusts_10m'];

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

// Model candidates and request settings. Model IDs are candidates taken from Open-Meteo's
// public docs and source; none was verified with a live request from the build environment
// (network blocked there). The coverage check in the app tries each one and drops IDs the
// API rejects, so a wrong ID costs one call and is then skipped.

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

// Several spellings per ensemble model: the spec cites `dwd_icon_seamless_eps` as verified on the
// Ensemble page, older API versions used `icon_seamless`. The first ID that works is kept.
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

export const RAIN_THRESHOLDS = [0.1, 1, 5];
export const VERIFY_DAYS = 30;

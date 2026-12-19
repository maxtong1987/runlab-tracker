"""
Backward-compatible facade for Google Health API v4 & Open-Meteo utilities.
Implementation is split into focused modules under backend/:
  - backend.gh_auth       (OAuth 2.0, token storage, HTTP pagination, timestamp parsers)
  - backend.gh_biometrics (Concurrent daily biometrics, Sleep stages, Readiness scoring)
  - backend.gh_exercises  (Exercise sync, mobilityMetrics, intraday cadence/HR, TCX export)
  - backend.weather       (Open-Meteo lookup, heat-adjusted EF_HRR)
"""

from backend.gh_auth import (  # noqa: F401
    API_BASE,
    PENDING_STATES,
    SCOPES,
    _api_get,
    _fmt_proto_date,
    _load_client_config,
    _load_tokens,
    _paginate_datatype,
    _parse_offset_tz,
    _parse_sleep_dt,
    _save_tokens,
    build_auth_url,
    disconnect,
    exchange_code,
    get_status,
    get_valid_access_token,
    parse_start_epoch,
    save_client_credentials,
)
from backend.gh_biometrics import (  # noqa: F401
    compute_readiness,
    fetch_career_biometrics,
    fetch_daily_biometrics,
    fetch_sleep_sessions,
)
from backend.gh_exercises import (  # noqa: F401
    build_hr_tcx_from_exercise,
    export_exercise_tcx,
    extract_mobility_metrics,
    fetch_all_exercises,
    fetch_intraday_cadence,
    fetch_intraday_hr,
    fetch_run_vo2_max,
    list_exercises,
    map_exercise_type,
)
from backend.weather import (  # noqa: F401
    deg_to_compass,
    fetch_weather_open_meteo,
    heat_adjust_ef,
)

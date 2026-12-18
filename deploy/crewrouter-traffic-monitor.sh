#!/bin/sh
set -eu

status=${CREWROUTER_TRAFFIC_STATUS:-/run/crewrouter-traffic-status}
data_dir=${CREWROUTER_TRAFFIC_DIR:-/data/CrewRouter/data}
enabled=${CREWROUTER_TRAFFIC_ENABLED:-1}
alert_file=${CREWROUTER_TRAFFIC_ALERT_FILE:-/run/crewrouter-traffic-alert}
max_bytes_per_hour=${CREWROUTER_TRAFFIC_MAX_BYTES_PER_HOUR:-0}
max_bytes_per_day=${CREWROUTER_TRAFFIC_MAX_BYTES_PER_DAY:-0}
ingress_hourly_bytes=${CREWROUTER_ESA_HOURLY_BYTES:-0}
ingress_enabled=${CREWROUTER_ESA_ENABLED:-0}

if [ "$enabled" != 1 ]; then
  printf 'disabled\tunknown\t0\t0\t0\t0\t0\n' > "$status"
  exit 0
fi

now=$(date +%s)
healthy=0
curl --noproxy '*' --silent --fail --max-time 5 \
  http://127.0.0.1:20003/api/version >/dev/null && healthy=1

hour_bytes=0
day_bytes=0
if [ -d "$data_dir" ]; then
  current_hour=$(date -u +%Y-%m-%dT%H:00:00Z)
  oldest=$(date -u -d '24 hours ago' +%Y-%m-%dT%H:00:00Z)
  files=$(find "$data_dir" -maxdepth 1 -type f -name 'traffic-????-??-??.jsonl' -printf '%p\n' 2>/dev/null || true)
  if [ -n "$files" ]; then
    summary=$(printf '%s\n' "$files" | xargs awk -v oldest="$oldest" -v current_hour="$current_hour" '
      /^\{/ {
        match($0, /"ts":"[^"]+"/); if (!RSTART) next
        ts=substr($0,RSTART+6,RLENGTH-7)
        if (ts < oldest) next
        match($0, /"bytes":[0-9]+/); if (!RSTART) next
        bytes=substr($0,RSTART+8,RLENGTH-8)+0
        match($0, /"requests":[0-9]+/); if (!RSTART) next
        requests=substr($0,RSTART+11,RLENGTH-11)+0
        day_bytes += bytes*requests
        if (ts >= current_hour) hour_bytes += bytes*requests
      }
      END { printf "%d %d\n", hour_bytes, day_bytes }
    ')
    hour_bytes=$(printf '%s\n' "$summary" | awk '{print $1+0}')
    day_bytes=$(printf '%s\n' "$summary" | awk '{print $2+0}')
  fi
fi

alert=0
reason=''
if [ "$healthy" != 1 ]; then
  reason=unhealthy
elif [ "$max_bytes_per_hour" -gt 0 ] 2>/dev/null && [ "$hour_bytes" -ge "$max_bytes_per_hour" ]; then
  alert=1
  reason=origin-hourly-threshold
elif [ "$max_bytes_per_day" -gt 0 ] 2>/dev/null && [ "$day_bytes" -ge "$max_bytes_per_day" ]; then
  alert=1
  reason=origin-daily-threshold
elif [ "$healthy" = 1 ] && [ "$ingress_enabled" = 1 ] && [ "$ingress_hourly_bytes" -gt 0 ] 2>/dev/null; then
  reason=ingress-observation
fi

state=ok
[ "$healthy" = 1 ] || state=unhealthy
printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
  "$state" "$reason" "$now" "$hour_bytes" "$day_bytes" "$ingress_hourly_bytes" "$healthy" > "$status"

if [ "$alert" = 1 ]; then
  [ -f "$alert_file" ] || {
    printf '%s\t%s\t%s\t%s\n' "$reason" "$hour_bytes" "$day_bytes" "$now" > "$alert_file"
    logger -t crewrouter-traffic "origin traffic alert: reason=$reason hour_bytes=$hour_bytes day_bytes=$day_bytes"
  }
else
  rm -f "$alert_file"
fi

if [ -n "${CREWROUTER_TRAFFIC_WEBHOOK:-}" ] && [ -f "$alert_file" ] && [ "$(cut -f1 "$alert_file")" = "$reason" ]; then
  payload=$(printf '{"event":"crewrouter_traffic","reason":"%s","hour_bytes":%s,"day_bytes":%s,"timestamp":"%s"}' \
    "$reason" "$hour_bytes" "$day_bytes" "$(date -u +%FT%TZ)")
  curl --silent --fail --max-time 10 -X POST \
    -H 'Content-Type: application/json' --data "$payload" "$CREWROUTER_TRAFFIC_WEBHOOK" >/dev/null || true
fi

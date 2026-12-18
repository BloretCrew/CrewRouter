#!/bin/sh
set -eu

status=${CREWROUTER_TRAFFIC_STATUS:-/run/crewrouter-traffic-status}
data_dir=${CREWROUTER_TRAFFIC_DIR:-/data/CrewRouter/data}
enabled=${CREWROUTER_TRAFFIC_ENABLED:-1}
alert_file=${CREWROUTER_TRAFFIC_ALERT_FILE:-/run/crewrouter-traffic-alert}
webhook_sent_file=${CREWROUTER_TRAFFIC_WEBHOOK_SENT:-/run/crewrouter-traffic-webhook-sent}
public_probe_file=${CREWROUTER_TRAFFIC_PUBLIC_PROBE_FILE:-/run/crewrouter-traffic-public-probe}
max_bytes_per_hour=${CREWROUTER_TRAFFIC_MAX_BYTES_PER_HOUR:-0}
max_bytes_per_day=${CREWROUTER_TRAFFIC_MAX_BYTES_PER_DAY:-0}
ingress_hourly_bytes=${CREWROUTER_ESA_HOURLY_BYTES:-0}
ingress_enabled=${CREWROUTER_ESA_ENABLED:-0}
public_probe_enabled=${CREWROUTER_TRAFFIC_PUBLIC_PROBE:-1}
public_probe_interval=${CREWROUTER_TRAFFIC_PUBLIC_PROBE_INTERVAL_SECONDS:-300}
public_url=${CREWROUTER_TRAFFIC_PUBLIC_URL:-https://router.bloret.net}

if [ "$enabled" != 1 ]; then
  printf 'disabled\tunknown\t0\t0\t0\t0\t0\t\t0\tdisabled\tdisabled\n' > "$status"
  rm -f "$alert_file" "$webhook_sent_file"
  exit 0
fi

now=$(date +%s)
healthy=0
if curl --noproxy '*' --silent --fail --max-time 5 --output /dev/null \
  http://127.0.0.1:20003/api/version; then
  healthy=1
fi

hour_bytes=0
day_bytes=0
if [ -d "$data_dir" ]; then
  current_hour=$(date -u +%Y-%m-%dT%H:00:00Z)
  oldest=$(date -u -d '24 hours ago' +%Y-%m-%dT%H:00:00Z)
  files=$(find "$data_dir" -maxdepth 1 -type f -name 'traffic-????-??-??.jsonl' -printf '%p\n' 2>/dev/null || true)
  if [ -n "$files" ]; then
    # bytes 字段已经聚合了该桶内全部响应的累计字节。
    summary=$(printf '%s\n' "$files" | xargs awk -v oldest="$oldest" -v current_hour="$current_hour" '
      BEGIN { hour_bytes = 0; day_bytes = 0 }
      /^\{/ {
        match($0, /"ts":"[^"]+"/); if (!RSTART) next
        ts=substr($0,RSTART+6,RLENGTH-7)
        if (ts < oldest) next
        match($0, /"bytes":[0-9]+/); if (!RSTART) next
        bytes=substr($0,RSTART+8,RLENGTH-8)+0
        day_bytes += bytes
        if (ts >= current_hour) hour_bytes += bytes
      }
      END { printf "%.0f %.0f\n", hour_bytes, day_bytes }
    ')
    hour_bytes=$(printf '%s\n' "$summary" | awk '{print $1+0}')
    day_bytes=$(printf '%s\n' "$summary" | awk '{print $2+0}')
  fi
fi

public_code=''
public_checked_at=0
public_state='unknown'
if [ "$public_probe_enabled" != 1 ]; then
  public_state=disabled
else
  last_checked_at=0
  last_public_code=''
  last_public_state='unknown'
  if [ -f "$public_probe_file" ]; then
    IFS="$(printf '\t')" read -r last_checked_at last_public_code last_public_state < "$public_probe_file" || true
    case "$last_checked_at" in ''|*[!0-9]*) last_checked_at=0 ;; esac
  fi

  if [ "$healthy" = 1 ] && { [ "$last_checked_at" -le 0 ] || [ $((now - last_checked_at)) -ge "$public_probe_interval" ]; }; then
    probe_output=$(curl --silent --show-error --location --max-redirs 3 \
      --connect-timeout 3 --max-time 8 --output /dev/null \
      --write-out '%{http_code}' "${public_url%/}/api/version" 2>/dev/null || true)
    case "$probe_output" in
      [0-9][0-9][0-9]) public_code=$probe_output ;;
      *) public_code=0 ;;
    esac
    public_checked_at=$now
    case "$public_code" in
      429) public_state=esa-429 ;;
      000|0) public_state=unreachable ;;
      200|201|202|203|204|206|301|302|303|304|307|308) public_state=ok ;;
      *) public_state=http-$public_code ;;
    esac
    printf '%s\t%s\t%s\n' "$public_checked_at" "$public_code" "$public_state" > "$public_probe_file"
  else
    public_checked_at=$last_checked_at
    public_code=$last_public_code
    public_state=${last_public_state:-unknown}
  fi
fi

origin_state=ok
[ "$healthy" = 1 ] || origin_state=unhealthy

alert=0
reason=''
if [ "$healthy" != 1 ]; then
  alert=1
  reason=unhealthy
elif [ "$public_state" = esa-429 ]; then
  alert=1
  reason=esa-429
elif [ "$public_state" = unreachable ]; then
  alert=1
  reason=public-unreachable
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
[ "$public_state" = esa-429 ] && state=warn
[ "$public_state" = unreachable ] && state=warn
[ "$healthy" != 1 ] && state=unhealthy

printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' \
  "$state" "$reason" "$now" "$hour_bytes" "$day_bytes" "$ingress_hourly_bytes" \
  "$healthy" "$public_code" "$public_checked_at" "$public_state" "$origin_state" > "$status"

if [ "$alert" = 1 ]; then
  if [ ! -f "$alert_file" ] || [ "$(cut -f1 "$alert_file")" != "$reason" ]; then
    printf '%s\t%s\t%s\t%s\n' "$reason" "$hour_bytes" "$day_bytes" "$now" > "$alert_file"
    rm -f "$webhook_sent_file"
    logger -t crewrouter-traffic "origin traffic alert: reason=$reason hour_bytes=$hour_bytes day_bytes=$day_bytes"
  fi
else
  rm -f "$alert_file" "$webhook_sent_file"
fi

if [ -n "${CREWROUTER_TRAFFIC_WEBHOOK:-}" ] && [ "$alert" = 1 ] \
  && [ ! -f "$webhook_sent_file" ]; then
  payload=$(printf '{"event":"crewrouter_traffic","reason":"%s","hour_bytes":%s,"day_bytes":%s,"public_http_code":%s,"timestamp":"%s"}' \
    "$reason" "$hour_bytes" "$day_bytes" "${public_code:-0}" "$(date -u +%FT%TZ)")
  if curl --silent --fail --max-time 10 -X POST \
    -H 'Content-Type: application/json' --data "$payload" "$CREWROUTER_TRAFFIC_WEBHOOK" >/dev/null; then
    printf '%s\t%s\n' "$reason" "$now" > "$webhook_sent_file"
  fi
fi

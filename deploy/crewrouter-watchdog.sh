#!/bin/sh
set -eu

marker=/run/crewrouter-watchdog-unhealthy
state=$(systemctl show crewrouter.service --property=ActiveState --value)

# Allow systemd's startup and shutdown jobs to finish without interference.
case "$state" in
  activating|deactivating|reloading)
    exit 0
    ;;
esac

if [ "$state" = active ] && curl --noproxy '*' --fail --silent --show-error --max-time 5 http://127.0.0.1:20003/api/version >/dev/null; then
  rm -f "$marker"
  exit 0
fi

now=$(date +%s)
if [ ! -f "$marker" ]; then
  printf '%s\n' "$now" > "$marker"
  echo 'CrewRouter unhealthy; waiting 60 seconds before recovery'
  exit 0
fi

since=$(cat "$marker")
case "$since" in
  ''|*[!0-9]*) printf '%s\n' "$now" > "$marker"; exit 0 ;;
esac
if [ "$((now - since))" -lt 60 ]; then
  exit 0
fi

echo 'CrewRouter unhealthy for at least 60 seconds; restarting service'
# Keep the marker on failure so the next run retries.
systemctl restart crewrouter.service
rm -f "$marker"

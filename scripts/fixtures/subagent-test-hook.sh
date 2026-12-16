#!/bin/sh
payload=$(cat)
case "$payload" in
  *'[subagent:'*'hold for subagent controls'*) ;;
  *) exit 0 ;;
esac
touch "$BLORA_TEST_AGENT_GATE/ready"
attempt=0
while [ ! -f "$BLORA_TEST_AGENT_GATE/release" ] && [ "$attempt" -lt 90 ]; do
  sleep 0.1
  attempt=$((attempt + 1))
done

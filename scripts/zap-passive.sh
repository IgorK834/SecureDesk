#!/bin/sh
set -eu

plan=deploy/zap/passive.yml
requests=$(sed -n 's/^[[:space:]]*-[[:space:]]*url:[[:space:]]*//p' "$plan")
if [ -z "$requests" ] || printf '%s\n' "$requests" | grep -Eqv '^http://frontend:8080/[[:alnum:]_/-]*$'; then
  echo 'The passive baseline accepts only requests to the isolated Compose frontend.' >&2
  exit 1
fi

project=securedesk-zap-$$
network="$project-internal"
report_dir=${1:?Specify the report directory}
mkdir -p "$report_dir"
report_dir=$(cd "$report_dir" && pwd)
scratch=$(mktemp -d)
work="$scratch/report"
mkdir -m 0777 "$work"
export SECUREDESK_HTTP_PORT=0

compose() { docker compose -p "$project" "$@"; }
cleanup() {
  rm -rf "$scratch"
  compose down --volumes
  docker network rm "$network" >/dev/null
}
docker network create --internal "$network" >/dev/null
trap cleanup EXIT
compose up --build --wait --wait-timeout 120
frontend=$(compose ps --quiet frontend)
docker network connect --alias frontend "$network" "$frontend"
app_secrets=$(docker inspect "$(compose ps -q backend)" --format '{{range .Mounts}}{{if eq .Destination "/app-secrets"}}{{.Name}}{{end}}{{end}}')
test -n "$app_secrets"
sessions=$(compose run --rm --no-deps -T -e SECUREDESK_ZAP_FIXTURE=1 \
  -v "$app_secrets:/app-secrets:ro" \
  -v "$PWD/deploy/zap/session-fixture.ts:/app/apps/backend/scripts/zap-fixture.ts:ro" \
  --entrypoint node seed --env-file=/app-secrets/application.env --import tsx apps/backend/scripts/zap-fixture.ts)
guest=$(printf '%s' "$sessions" | jq -er '.guest1 | select(test("^sd_session=[A-Za-z0-9_-]{43}$"))')
manager=$(printf '%s' "$sessions" | jq -er '.manager1 | select(test("^sd_session=[A-Za-z0-9_-]{43}$"))')
sed -e "s/ZAP_GUEST_SESSION/$guest/" -e "s/ZAP_MANAGER_SESSION/$manager/" \
  "$plan" > "$work/plan.yml"
chmod 0644 "$work/plan.yml"

# Fixed Compose-only destination and ordinary GET requests in the checked-in plan.
zap_status=0
docker run --rm --network "$network" --cap-drop=ALL --security-opt=no-new-privileges \
  --mount "type=bind,source=$work/plan.yml,target=/zap/passive.yml,readonly" \
  --mount "type=bind,source=$work,target=/zap/wrk" \
  ghcr.io/zaproxy/zaproxy:stable@sha256:9624669db72f54d86c4b46a7064518bd9bf79d8c61a4c31befa9923489f328af \
  zap.sh -cmd -silent -autorun /zap/passive.yml >"$scratch/zap.log" 2>&1 || zap_status=$?
sed -e "s/${guest#*=}/[redacted]/g" -e "s/${manager#*=}/[redacted]/g" "$scratch/zap.log"

test -s "$work/baseline.html"
test -s "$work/baseline.json"
if grep -Fq -e "${guest#*=}" -e "${manager#*=}" "$work/baseline.html" "$work/baseline.json"; then
  echo 'Suppressed a report that contained a disposable session value.' >&2
  exit 1
fi
cp "$work/baseline.html" "$work/baseline.json" "$report_dir/"
test "$zap_status" -eq 0
jq -e --rawfile accepted deploy/zap/zap-rules.tsv '
  ($accepted | split("\n") | map(select(length > 0 and (startswith("#") | not)))) as $rules |
  ($rules | all(test("^[0-9]+\t[^[:space:]].*"))) and
  (.site | length > 0 and all(.[]; .["@name"] == "http://frontend:8080")) and
  ([.site[].alerts[]? | select((.riskcode | tostring) == "3") | .pluginid | tostring] -
    ($rules | map(split("\t")[0])) | length == 0)
' "$work/baseline.json" >/dev/null

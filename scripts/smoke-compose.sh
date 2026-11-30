#!/bin/sh
set -eu

project=${1:?Specify the Compose project name}
compose() { docker compose -p "$project" "$@"; }
origin="http://localhost:${SECUREDESK_HTTP_PORT:-8080}"

curl --fail --silent --show-error "$origin/api/health" | jq -e '.status == "ok"' >/dev/null
curl --fail --silent --show-error "$origin/login" | grep -q '<app-root'

for service in init postgres migrate seed backend redis frontend; do
  container=$(compose ps --all --quiet "$service")
  docker inspect "$container" | jq -e '.[0] |
    (.Config.User | test("^[1-9][0-9]*:[1-9][0-9]*$")) and
    .HostConfig.ReadonlyRootfs and (.HostConfig.CapDrop | index("ALL") != null)' >/dev/null
done

test "$(compose exec -T redis redis-cli ping)" = PONG

compose exec -T postgres sh -ec '
  query="SELECT count(*) FROM tickets"
  test "$(psql -XAt -U postgres -d securedesk -c "$query")" -eq 5
'
compose run --rm --no-deps --entrypoint sh seed -ec \
  'test "$(stat -c %a apps/backend/.local/initial-credentials.txt)" = 600'

backend_size=$(docker image inspect securedesk-backend:local --format '{{.Size}}')
test "$backend_size" -lt 400000000

for image in securedesk-backend:local securedesk-frontend:local securedesk-db-tools:local; do
  docker image history --no-trunc --format '{{.CreatedBy}}' "$image" |
    compose exec -T backend node --env-file=/app-secrets/application.env -e '
      const input = require("node:fs").readFileSync(0, "utf8");
      const keys = ["CSRF_SECRET", "TOTP_ENCRYPTION_KEY", "CAPTCHA_HMAC_SECRET", "AUDIT_SUBJECT_PEPPER", "DATABASE_URL"];
      if (keys.some(key => !process.env[key] || input.includes(process.env[key]))) process.exitCode = 1;
    '
done

echo "SEC-118 passed. Backend image size: $backend_size bytes."

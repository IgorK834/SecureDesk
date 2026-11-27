#!/bin/sh
set -eu

project=${1:?Specify the Compose project name}
compose() { docker compose -p "$project" "$@"; }

curl --fail --silent --show-error http://localhost:8080/api/health | jq -e '.status == "ok"' >/dev/null
curl --fail --silent --show-error http://localhost:8080/login | grep -q '<app-root'

for service in migrate seed backend frontend; do
  container=$(compose ps --all --quiet "$service")
  docker inspect "$container" | jq -e '.[0] |
    (.Config.User | test("^(1000:1000|10001:10001)$")) and
    .HostConfig.ReadonlyRootfs and (.HostConfig.CapDrop | index("ALL") != null)' >/dev/null
done

compose exec -T backend node -e '
  const db = require("better-sqlite3")("/data/securedesk.sqlite", {readonly: true});
  if (db.prepare("SELECT count(*) AS n FROM tickets").get().n !== 5) process.exitCode = 1;
  db.close();
'
compose run --rm --no-deps --entrypoint sh seed -ec \
  'test "$(stat -c %a apps/backend/.local/initial-credentials.txt)" = 600'

backend_size=$(docker image inspect securedesk-backend:local --format '{{.Size}}')
test "$backend_size" -lt 400000000
echo "SEC-118 passed. Backend image size: $backend_size bytes."

for image in securedesk-backend:local securedesk-frontend:local securedesk-db-tools:local; do
  docker image history --no-trunc --format '{{.CreatedBy}}' "$image" |
    compose exec -T backend node --env-file=/data/demo-secrets.env -e '
      const input = require("node:fs").readFileSync(0, "utf8");
      const keys = ["CSRF_SECRET", "TOTP_ENCRYPTION_KEY", "CAPTCHA_HMAC_SECRET", "AUDIT_SUBJECT_PEPPER"];
      if (keys.some(key => !process.env[key] || input.includes(process.env[key]))) process.exitCode = 1;
    '
done

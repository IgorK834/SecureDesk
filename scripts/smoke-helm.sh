#!/bin/sh
set -eu

cluster=${1:?Specify the kind test cluster}
secret_dir=$(mktemp -d)
trap 'rm -rf "$secret_dir"' EXIT
kind load docker-image --name "$cluster" securedesk-backend:local securedesk-frontend:local securedesk-db-tools:local
for setting in CSRF_SECRET TOTP_ENCRYPTION_KEY CAPTCHA_HMAC_SECRET AUDIT_SUBJECT_PEPPER; do
  printf '%s=%s\n' "$setting" "$(openssl rand -base64 32)"
done > "$secret_dir/app"
for setting in POSTGRES_PASSWORD REDIS_PASSWORD; do
  printf '%s=%s\n' "$setting" "$(openssl rand -base64 32)"
done > "$secret_dir/databases"
kubectl create namespace securedesk-smoke
kubectl -n securedesk-smoke create secret generic securedesk-app --from-env-file="$secret_dir/app"
kubectl -n securedesk-smoke create secret generic securedesk-databases --from-env-file="$secret_dir/databases"
helm install securedesk deploy/helm/securedesk --namespace securedesk-smoke --wait --timeout 4m \
  --set images.backend=securedesk-backend:local --set images.frontend=securedesk-frontend:local \
  --set images.dbTools=securedesk-db-tools:local --set appOrigin=http://localhost:18080 --set cookieSecure=false \
  --set postgresql.enabled=true --set redis.enabled=true
kubectl -n securedesk-smoke port-forward service/securedesk-frontend 18080:8080 >/dev/null &
forward=$!
trap 'kill "$forward"; rm -rf "$secret_dir"' EXIT
curl --fail --silent --show-error --retry 8 --retry-connrefused http://localhost:18080/api/health |
  jq -e '.status == "ok"' >/dev/null
echo 'Helm app, PostgreSQL and Redis are ready. The frontend proxy returned HTTP 200.'

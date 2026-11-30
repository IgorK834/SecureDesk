#!/bin/sh
set -eu

cluster=${1:?Specify the kind test cluster}
secret_dir=$(mktemp -d)
trap 'rm -rf "$secret_dir"' EXIT
kind load docker-image --name "$cluster" securedesk-backend:local securedesk-frontend:local securedesk-db-tools:local
for setting in CSRF_SECRET TOTP_ENCRYPTION_KEY CAPTCHA_HMAC_SECRET AUDIT_SUBJECT_PEPPER; do
  printf '%s=%s\n' "$setting" "$(openssl rand -base64 32)"
done > "$secret_dir/app"
migrator=$(openssl rand -hex 32)
app=$(openssl rand -hex 32)
printf 'DATABASE_URL=postgresql://securedesk_app:%s@securedesk-postgresql/securedesk\n' "$app" >> "$secret_dir/app"
printf 'DATABASE_MIGRATOR_URL=postgresql://securedesk_migrator:%s@securedesk-postgresql/securedesk\n' "$migrator" > "$secret_dir/migrator"
{
  printf 'POSTGRES_PASSWORD=%s\n' "$(openssl rand -hex 32)"
  printf 'SECUREDESK_MIGRATOR_PASSWORD=%s\n' "$migrator"
  printf 'SECUREDESK_APP_PASSWORD=%s\n' "$app"
  printf 'REDIS_PASSWORD=%s\n' "$(openssl rand -hex 32)"
} > "$secret_dir/databases"
kubectl create namespace securedesk-smoke
kubectl -n securedesk-smoke create secret generic securedesk-app --from-env-file="$secret_dir/app"
kubectl -n securedesk-smoke create secret generic securedesk-migrator --from-env-file="$secret_dir/migrator"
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
echo 'Helm PostgreSQL API returned HTTP 200 through the frontend proxy.'

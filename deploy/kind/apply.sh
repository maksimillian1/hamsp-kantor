#!/usr/bin/env bash
# Deploys KANTOR to the HAMSP kind cluster (cngp-demo) in platform mode.
# Needs the platform's bootstrap-tenants.sh to have run: it writes app-kantor/kantor-oidc.
set -euo pipefail
cd "$(dirname "$0")"

CLUSTER="${CLUSTER:-cngp-demo}"
NS=app-kantor
REPO_ROOT="$(git rev-parse --show-toplevel)"

[[ "$(kubectl config current-context)" == "kind-${CLUSTER}" ]] || { echo "kubectl context is not kind-${CLUSTER}" >&2; exit 1; }
kubectl -n "${NS}" get secret kantor-oidc >/dev/null || { echo "no ${NS}/kantor-oidc; run the platform's bootstrap-tenants.sh" >&2; exit 1; }

echo "Building and loading the images..."
for part in backend frontend; do
  docker build -q -f "${REPO_ROOT}/Dockerfile.${part}" -t "hamsp-kantor-${part}:dev" "${REPO_ROOT}" >/dev/null
  kind load docker-image "hamsp-kantor-${part}:dev" --name "${CLUSTER}" >/dev/null
done

secret() { kubectl -n "$1" get secret "$2" -o "jsonpath={.data.$3}" | base64 -d; }
app_pw=$(secret database kantor-db password)
owner_pw=$(secret database kantor-owner password)

# Keys are generated once and kept, so a rerun does not make encrypted data unreadable.
existing() { kubectl -n "${NS}" get secret kantor-runtime -o "jsonpath={.data.$1}" 2>/dev/null | base64 -d || true; }
jwt=$(existing JWT_SECRET); [[ -n "${jwt}" ]] || jwt=$(openssl rand -hex 32)
dek=$(existing DATA_ENCRYPTION_KEY); [[ -n "${dek}" ]] || dek=$(openssl rand -hex 32)
s3_secret=$(existing S3_SECRET_ACCESS_KEY); [[ -n "${s3_secret}" ]] || s3_secret=$(openssl rand -hex 20)

echo "MinIO bucket and user for KANTOR..."
minio_image=$(kubectl -n minio get deploy minio -o jsonpath='{.spec.template.spec.containers[0].image}')
# A pod of its own: mc inside the MinIO pod pushes it past its memory limit.
kubectl -n minio delete pod kantor-mc --ignore-not-found >/dev/null
kubectl -n minio run kantor-mc --rm -i --quiet --restart=Never --image="${minio_image}" \
  --env=MINIO_USER="$(secret minio minio root-user)" --env=MINIO_PW="$(secret minio minio root-password)" \
  --env=KANTOR_S3_SECRET="${s3_secret}" --command -- bash -s <<'SH' >/dev/null
set -e
mc alias set local http://minio.minio.svc:9000 "${MINIO_USER}" "${MINIO_PW}" >/dev/null
mc mb --ignore-existing local/kantor
cat >/tmp/kantor-policy.json <<'JSON'
{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:GetBucketLocation","s3:ListBucket"],"Resource":["arn:aws:s3:::kantor"]},{"Effect":"Allow","Action":["s3:GetObject","s3:PutObject","s3:DeleteObject"],"Resource":["arn:aws:s3:::kantor/*"]}]}
JSON
mc admin policy create local kantor /tmp/kantor-policy.json
mc admin user add local kantor "${KANTOR_S3_SECRET}"
mc admin policy attach local kantor --user kantor 2>/dev/null || true
SH

kubectl apply -f namespace.yaml >/dev/null
kubectl -n "${NS}" create secret generic kantor-runtime \
  --from-literal=DATABASE_URL="postgres://kantor_app:${app_pw}@main-pg-cluster-pooler-rw.database.svc:5432/kantor?sslmode=require" \
  --from-literal=JWT_SECRET="${jwt}" --from-literal=DATA_ENCRYPTION_KEY="${dek}" \
  --from-literal=S3_ACCESS_KEY_ID=kantor --from-literal=S3_SECRET_ACCESS_KEY="${s3_secret}" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl -n "${NS}" create secret generic kantor-migrate \
  --from-literal=DATABASE_URL="postgres://kantor_owner:${owner_pw}@main-pg-cluster-rw.database.svc:5432/kantor?sslmode=require" \
  --dry-run=client -o yaml | kubectl apply -f - >/dev/null

echo "Migrations..."
kubectl -n "${NS}" delete job kantor-migrate --ignore-not-found >/dev/null
kubectl apply -k . >/dev/null
kubectl -n "${NS}" wait --for=condition=complete job/kantor-migrate --timeout=5m
kubectl -n "${NS}" rollout restart deployment/kantor-backend deployment/kantor-frontend >/dev/null
kubectl -n "${NS}" rollout status deployment/kantor-backend --timeout=5m
kubectl -n "${NS}" rollout status deployment/kantor-frontend --timeout=5m
echo "KANTOR: http://kantor.localtest.me:30080"

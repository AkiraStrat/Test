#!/usr/bin/env bash
#
# Redeploy the current branch onto the EC2 box.
#
#   HOST=ubuntu@1.2.3.4 ./deploy/deploy.sh
#
# Assumes setup-ec2.sh has already run once. .env and data/ are never touched,
# so the SQLite database and your credentials survive every deploy.
set -euo pipefail

HOST="${HOST:?set HOST=user@ip}"
APP_DIR="${APP_DIR:-atlas}"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"

echo "==> Deploying ${BRANCH} to ${HOST}:${APP_DIR}"

# rsync rather than git pull: the box needs no deploy key and no repo access.
rsync -az --delete \
  --exclude node_modules \
  --exclude dist \
  --exclude data \
  --exclude logs \
  --exclude .env \
  --exclude .git \
  ./ "${HOST}:${APP_DIR}/"

ssh "$HOST" bash -lc "'
  set -euo pipefail
  cd ${APP_DIR}
  npm install --include=dev
  npm run build
  pm2 restart atlas --update-env
  pm2 save
  sleep 2
  pm2 status atlas
'"

echo "==> Deployed. Tail the logs with: ssh ${HOST} pm2 logs atlas"

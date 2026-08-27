#!/usr/bin/env bash
#
# One-time provisioning for a fresh Ubuntu 22.04/24.04 EC2 instance.
#
#   scp -r . ubuntu@<host>:~/atlas
#   ssh ubuntu@<host> 'bash ~/atlas/deploy/setup-ec2.sh'
#
# A t3.small is enough. The instance needs no inbound ports at all: Telegram is
# reached by outbound long-polling, so the security group can allow SSH only
# (or nothing, if you use SSM Session Manager).
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/atlas}"
NODE_MAJOR=22

echo "==> Updating apt"
sudo apt-get update -y
sudo apt-get install -y curl ca-certificates git build-essential python3

if ! command -v node >/dev/null 2>&1 || [ "$(node -v | cut -d. -f1 | tr -d v)" -lt "$NODE_MAJOR" ]; then
  echo "==> Installing Node ${NODE_MAJOR}"
  curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | sudo -E bash -
  sudo apt-get install -y nodejs
fi
echo "Node $(node -v), npm $(npm -v)"

echo "==> Installing PM2"
sudo npm install -g pm2

cd "$APP_DIR"

echo "==> Installing dependencies"
npm ci --omit=dev || npm install --omit=dev
# tsc lives in devDependencies; install the full tree just long enough to build.
npm install --include=dev
npm run build

echo "==> Installing Chromium for Playwright"
# --with-deps pulls the shared libraries headless Chromium needs on a bare AMI.
npx playwright install --with-deps chromium

if [ ! -f .env ]; then
  cp .env.example .env
  echo
  echo "!! Created .env from the template. Fill it in before starting:"
  echo "     nano $APP_DIR/.env"
  echo
fi

mkdir -p logs data

echo "==> Configuring PM2"
pm2 start ecosystem.config.cjs --env production || pm2 restart atlas
pm2 save
# Prints a sudo command you must run once so PM2 comes back after a reboot.
pm2 startup systemd -u "$USER" --hp "$HOME" | tail -n 3

echo
echo "==> Done. Useful commands:"
echo "     pm2 logs atlas          follow the logs"
echo "     pm2 restart atlas       restart after editing .env"
echo "     pm2 monit               live resource view"

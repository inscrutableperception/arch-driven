#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-/srv/arch-driven/current}"

if ! id -u archdriven >/dev/null 2>&1; then
  sudo useradd --system --no-create-home --shell /usr/sbin/nologin archdriven
fi

sudo install -d -m 750 -o root -g archdriven /etc/arch-driven
if [ ! -f /etc/arch-driven/env ]; then
  sudo install -m 640 -o root -g archdriven /dev/null /etc/arch-driven/env
fi

sudo install -m 644 -o root -g root \
  "${APP_DIR}/deploy/arch-driven.service" \
  /etc/systemd/system/arch-driven.service

sudo systemctl daemon-reload
sudo systemctl enable --now arch-driven
sudo systemctl restart arch-driven

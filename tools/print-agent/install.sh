#!/usr/bin/env bash
# Sets up the PharmaCenter print agent on a Raspberry Pi wired to the Zebra.
#
#   curl -fsSL https://ship.pharmacenter.app/api/shipping/print-agent/install | sudo bash -s -- <AGENT_KEY>
#
# Get the key on the shipping page: Recent shipments -> Zebra line -> "New
# agent key" (admins). Safe to run again: it updates the agent and the key.
set -euo pipefail

APP_URL="${APP_URL:-https://ship.pharmacenter.app}"
KEY="${1:-}"
# Re-running to update: keep the key already on this Pi.
if [ -z "$KEY" ] && [ -f /etc/pharmacenter-print-agent.env ]; then
  KEY="$(sed -n 's/^AGENT_KEY=//p' /etc/pharmacenter-print-agent.env)"
fi
if [ -z "$KEY" ]; then read -rp "Agent key: " KEY < /dev/tty; fi
case "$KEY" in pca_*) ;; *) echo "That doesn't look like an agent key (it starts with pca_)."; exit 1;; esac
if [ "$(id -u)" -ne 0 ]; then echo "Run it with sudo."; exit 1; fi

echo "== Installing CUPS and Python"
apt-get update -qq
apt-get install -y -qq cups python3 curl poppler-utils >/dev/null

echo "== Finding the Zebra on USB"
systemctl enable --now cups >/dev/null 2>&1 || true
URI=""
for i in 1 2 3 4 5; do
  URI="$(lpinfo -v 2>/dev/null | awk '/usb:\/\/Zebra/ {print $2; exit}')"
  [ -n "$URI" ] && break
  sleep 2
done
if [ -z "$URI" ]; then
  echo "No Zebra found on USB. Check the cable and that the printer is on (green light), then run this again."
  exit 1
fi
echo "   $URI"

echo "== Adding it to CUPS as 'zebra' (ZPL, 4x6 in)"
lpadmin -p zebra -E -v "$URI" -m drv:///sample.drv/zebra.ppd
lpadmin -p zebra -o PageSize=w288h432 2>/dev/null || lpadmin -p zebra -o media=Custom.4x6in || true
lpadmin -d zebra
cupsenable zebra || true
cupsaccept zebra || true

echo "== Installing the agent"
install -d -m 755 /opt/pharmacenter-print-agent
curl -fsSL "$APP_URL/api/shipping/print-agent/agent" -o /opt/pharmacenter-print-agent/agent.py
chmod 755 /opt/pharmacenter-print-agent/agent.py

umask 077
cat > /etc/pharmacenter-print-agent.env <<CONF
APP_URL=$APP_URL
AGENT_KEY=$KEY
PRINTER_ID=zebra-1
CUPS_PRINTER=zebra
POLL_SECONDS=3
DARKNESS=15
TOP_OFFSET_DOTS=${TOP_OFFSET_DOTS:-162}
STOCK_LENGTH_DOTS=${STOCK_LENGTH_DOTS:-1370}
CONF
chmod 600 /etc/pharmacenter-print-agent.env

cat > /etc/systemd/system/pharmacenter-print-agent.service <<'UNIT'
[Unit]
Description=PharmaCenter Zebra print agent
Wants=network-online.target
After=network-online.target cups.service

[Service]
EnvironmentFile=/etc/pharmacenter-print-agent.env
ExecStart=/usr/bin/python3 /opt/pharmacenter-print-agent/agent.py
Restart=always
RestartSec=5
DynamicUser=yes
SupplementaryGroups=lp lpadmin

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable pharmacenter-print-agent >/dev/null
systemctl restart pharmacenter-print-agent
sleep 4
systemctl --no-pager --lines=5 status pharmacenter-print-agent || true
echo
echo "Done. On ship.pharmacenter.app the Zebra line should now say 'online'."
echo "Logs: journalctl -u pharmacenter-print-agent -f"

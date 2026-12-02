#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
VERSION="1.0.5"
ARCH="amd64"
PACKAGE="pharmacy-printer-agent"
BUILD="$ROOT/build/deb"
OUTPUT="$ROOT/dist/${PACKAGE}_${VERSION}_${ARCH}.deb"

rm -rf "$BUILD"
mkdir -p "$BUILD/DEBIAN"
mkdir -p "$BUILD/opt/pharmacy-printer-agent"
mkdir -p "$BUILD/usr/lib/systemd/system"
mkdir -p "$BUILD/usr/local/libexec"
mkdir -p "$BUILD/usr/local/bin"

# Application files
install -m 644 "$ROOT/server.js" "$BUILD/opt/pharmacy-printer-agent/server.js"
install -m 644 "$ROOT/package.json" "$BUILD/opt/pharmacy-printer-agent/package.json"

cp -r "$ROOT/printer" "$BUILD/opt/pharmacy-printer-agent/"
cp -r "$ROOT/receipts" "$BUILD/opt/pharmacy-printer-agent/"

# Package metadata
cat > "$BUILD/DEBIAN/control" <<EOF
Package: $PACKAGE
Version: $VERSION
Section: utils
Priority: optional
Architecture: $ARCH
Depends: nodejs (>= 20), cups-client, bluez, python3, adduser, systemd
Maintainer: Mtandao Ltd
Description: Pharmacy Management Local Thermal Printer Agent
 Local HTTP service for USB and Bluetooth ESC/POS thermal printers.
 Supports automatic startup and Bluetooth RFCOMM binding.
EOF

# Bluetooth binding helper
cat > "$BUILD/usr/local/libexec/pharmacy-printer-bind" <<'PYTHON'
#!/usr/bin/python3

import json
import os
import re
import subprocess
import sys

CONFIG = "/var/lib/pharmacy-printer-agent/config.json"
RFCOMM = "/usr/bin/rfcomm"

# Always release the previous binding first.
subprocess.run(
    [RFCOMM, "release", "0"],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL
)

if not os.path.exists(CONFIG):
    sys.exit(0)

try:
    with open(CONFIG, "r", encoding="utf-8") as file:
        config = json.load(file)

    if config.get("connectionType", "usb") != "bluetooth":
        sys.exit(0)

    address = str(config.get("bluetoothAddress", "")).upper()
    channel = int(config.get("bluetoothChannel", 1))

    if not re.fullmatch(r"([0-9A-F]{2}:){5}[0-9A-F]{2}", address):
        raise ValueError("Invalid Bluetooth MAC address")

    if channel < 1 or channel > 30:
        raise ValueError("Invalid RFCOMM channel")

    subprocess.run(
        [RFCOMM, "bind", "0", address, str(channel)],
        check=True
    )

    print(f"Bound Bluetooth printer {address} on RFCOMM channel {channel}")

except Exception as error:
    print(f"Bluetooth binding failed: {error}", file=sys.stderr)
    sys.exit(1)
PYTHON

chmod 755 "$BUILD/usr/local/libexec/pharmacy-printer-bind"

# Secure token display command. Requires root.
cat > "$BUILD/usr/local/bin/pharmacy-printer-token" <<'TOKENCLI'
#!/bin/sh
set -eu

TOKEN_FILE="/var/lib/pharmacy-printer-agent/printer-token"

if [ "$(id -u)" -ne 0 ]; then
    echo "Run this command using sudo:"
    echo "sudo pharmacy-printer-token"
    exit 1
fi

if [ ! -r "$TOKEN_FILE" ]; then
    echo "Printer token is not available."
    exit 1
fi

sed -n 's/^PRINTER_TOKEN=//p' "$TOKEN_FILE"
TOKENCLI

chmod 755 "$BUILD/usr/local/bin/pharmacy-printer-token"

# Bluetooth service
cat > "$BUILD/usr/lib/systemd/system/pharmacy-printer-bluetooth.service" <<'UNIT'
[Unit]
Description=Pharmacy Printer Bluetooth RFCOMM Binding
After=bluetooth.service
Requires=bluetooth.service

[Service]
Type=oneshot
ExecStart=/usr/local/libexec/pharmacy-printer-bind

[Install]
WantedBy=multi-user.target
UNIT

# Watch for printer configuration changes
cat > "$BUILD/usr/lib/systemd/system/pharmacy-printer-bluetooth.path" <<'UNIT'
[Unit]
Description=Watch Pharmacy Printer Bluetooth Configuration

[Path]
PathChanged=/var/lib/pharmacy-printer-agent/config.json
Unit=pharmacy-printer-bluetooth.service

[Install]
WantedBy=multi-user.target
UNIT

# Main printer agent
cat > "$BUILD/usr/lib/systemd/system/pharmacy-printer-agent.service" <<'UNIT'
[Unit]
Description=Pharmacy Local Thermal Printer Agent
After=network.target bluetooth.service pharmacy-printer-bluetooth.service
Requires=pharmacy-printer-bluetooth.service
Wants=pharmacy-printer-bluetooth.path

[Service]
Type=simple
User=pharmacy-printer
Group=pharmacy-printer
SupplementaryGroups=dialout lp

WorkingDirectory=/opt/pharmacy-printer-agent

Environment=NODE_ENV=production
Environment=PRINTER_PORT=3333
Environment=PRINTER_CONFIG_PATH=/var/lib/pharmacy-printer-agent/config.json
EnvironmentFile=/var/lib/pharmacy-printer-agent/printer-token
Environment=PRINTER_ALLOWED_ORIGINS=http://localhost:5173,http://127.0.0.1:5173,https://pharmacy.mtandao.app

ExecStart=/usr/bin/node /opt/pharmacy-printer-agent/server.js

Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

# Post-installation
cat > "$BUILD/DEBIAN/postinst" <<'POSTINST'
#!/bin/sh
set -e

if ! getent passwd pharmacy-printer >/dev/null; then
    adduser --system --group \
        --home /var/lib/pharmacy-printer-agent \
        --no-create-home \
        --shell /usr/sbin/nologin \
        pharmacy-printer
fi

adduser pharmacy-printer dialout || true
adduser pharmacy-printer lp || true

install -d -o pharmacy-printer -g pharmacy-printer -m 0750 \
    /var/lib/pharmacy-printer-agent

# Generate a unique token on first installation only.
# Preserve the existing token during package upgrades.
TOKEN_FILE="/var/lib/pharmacy-printer-agent/printer-token"

if [ ! -s "$TOKEN_FILE" ]; then
    TOKEN="$(python3 -c 'import secrets; print(secrets.token_hex(32))')"
    printf 'PRINTER_TOKEN=%s\n' "$TOKEN" > "$TOKEN_FILE"
fi

chown root:root "$TOKEN_FILE"
chmod 0600 "$TOKEN_FILE"

systemctl daemon-reload
systemctl enable pharmacy-printer-bluetooth.service
systemctl enable pharmacy-printer-bluetooth.path
systemctl enable pharmacy-printer-agent.service

systemctl start pharmacy-printer-bluetooth.path || true
systemctl reset-failed pharmacy-printer-bluetooth.service || true
systemctl start pharmacy-printer-bluetooth.service || true

systemctl restart pharmacy-printer-agent.service || \
    systemctl start pharmacy-printer-agent.service

exit 0
POSTINST

# Removal
cat > "$BUILD/DEBIAN/prerm" <<'PRERM'
#!/bin/sh
set -e

if [ "$1" = "remove" ]; then
    systemctl stop pharmacy-printer-agent.service || true
    systemctl stop pharmacy-printer-bluetooth.path || true
    systemctl stop pharmacy-printer-bluetooth.service || true

    systemctl disable pharmacy-printer-agent.service || true
    systemctl disable pharmacy-printer-bluetooth.path || true
    systemctl disable pharmacy-printer-bluetooth.service || true
fi

exit 0
PRERM

# Post-removal
cat > "$BUILD/DEBIAN/postrm" <<'POSTRM'
#!/bin/sh
set -e

systemctl daemon-reload || true

if [ "$1" = "purge" ]; then
    rm -rf /var/lib/pharmacy-printer-agent
fi

exit 0
POSTRM

chmod 755 "$BUILD/DEBIAN/postinst"
chmod 755 "$BUILD/DEBIAN/prerm"
chmod 755 "$BUILD/DEBIAN/postrm"

mkdir -p "$ROOT/dist"

dpkg-deb --build --root-owner-group "$BUILD" "$OUTPUT"

echo
echo "=============================================="
echo "Pharmacy Printer Agent package created:"
echo "$OUTPUT"
echo "=============================================="

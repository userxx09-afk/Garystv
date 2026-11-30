#!/usr/bin/env bash
# Install the GarysTV engine as an always-on service on an Ubuntu/Debian home server.
# TVs (Fire TV, Samsung) and the Windows app then use it over the home network.
#
#   sudo ./install/install-linux.sh                 # install or update
#   sudo ./install/install-linux.sh --uninstall     # remove the service (keeps settings and recordings)
#
# After that it updates itself from GitHub when Settings > Updates says (update-linux.sh).
#
# Options: --recordings DIR (default /var/lib/garystv/recordings), --port N (default 5480).
set -euo pipefail

APP_DIR=/opt/garystv
DATA_DIR=/var/lib/garystv
RECORDINGS="$DATA_DIR/recordings"
PORT=5480
UNINSTALL=0
SERVICE_USER=garystv
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

while [ $# -gt 0 ]; do
    case "$1" in
        --recordings) RECORDINGS="$2"; shift 2 ;;
        --port) PORT="$2"; shift 2 ;;
        --uninstall) UNINSTALL=1; shift ;;
        -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
        *) echo "Unknown option: $1 (see --help)" >&2; exit 1 ;;
    esac
done

if [ "$(id -u)" -ne 0 ]; then
    echo "Run with sudo: sudo $0 $*" >&2
    exit 1
fi

if [ "$UNINSTALL" -eq 1 ]; then
    systemctl disable --now garystv.service garystv-update.path garystv-nas.path mnt-garystvnas.mount 2>/dev/null || true
    rm -f /etc/systemd/system/garystv.service /etc/systemd/system/garystv-update.path /etc/systemd/system/garystv-update.service \
        /etc/systemd/system/garystv-nas.path /etc/systemd/system/garystv-nas.service /etc/systemd/system/mnt-garystvnas.mount /etc/garystv/nas-credentials
    rm -rf /usr/local/lib/garystv
    systemctl daemon-reload
    rm -rf "$APP_DIR"
    echo "Removed the GarysTV service. Settings and recordings are still in $DATA_DIR."
    exit 0
fi

# An update has these already; a first install fetches them.
if ! command -v node >/dev/null || ! command -v npm >/dev/null || ! command -v ffmpeg >/dev/null || ! command -v curl >/dev/null; then
    echo "==> Installing packages"
    apt-get update -qq
    apt-get install -y -qq nodejs npm ffmpeg curl
fi
# Network storage for recordings (Settings > Recording): shared folders (SMB) and NFS.
if ! command -v mount.cifs >/dev/null || ! command -v mount.nfs >/dev/null; then
    echo "==> Installing network-storage support"
    apt-get install -y -qq cifs-utils nfs-common || echo "   (couldn't install them now; GarysTV tries again when you connect network storage)"
fi
node_major="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$node_major" -lt 18 ]; then
    echo "GarysTV needs Node.js 18 or newer (found $(node -v))." >&2
    exit 1
fi

echo "==> Creating the '$SERVICE_USER' service account"
if ! id "$SERVICE_USER" >/dev/null 2>&1; then
    useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
fi

echo "==> Copying GarysTV to $APP_DIR"
install -d -m 755 "$APP_DIR"
rm -rf "${APP_DIR:?}/src" "${APP_DIR:?}/bin"
cp -r "$REPO_DIR/src" "$REPO_DIR/headless.js" "$REPO_DIR/package.json" "$REPO_DIR/package-lock.json" "$APP_DIR/"
# ffmpeg-ac4: sound for ATSC 3.0 antenna channels (tools/ffmpeg-ac4), when this download has it.
if [ -d "$REPO_DIR/bin" ]; then cp -r "$REPO_DIR/bin" "$APP_DIR/"; fi
# Only the engine's own libraries; Electron is for the Windows app.
(cd "$APP_DIR" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)
install -d -m 755 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"
install -d -m 775 -o "$SERVICE_USER" -g "$SERVICE_USER" "$RECORDINGS"
install -d -m 755 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR/update"
install -d -m 700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR/nas"

# IPTV logins live here, on this machine only (never in the code). Readable by root and the service.
SECRETS=/etc/garystv/secrets.env
if [ ! -f "$SECRETS" ]; then
    echo "==> Creating $SECRETS (for IPTV logins)"
    install -d -m 750 -o root -g "$SERVICE_USER" /etc/garystv
    cat > "$SECRETS" <<'EOF'
# GarysTV secrets: IPTV provider logins. Fill in, save, then: sudo systemctl restart garystv
# GarysTV adds each account as a channel source (and updates it when this file changes).
# Put several server addresses in quotes, separated by spaces; the first that answers is used.
#
# IPTV_NAME=My IPTV
# IPTV_SERVERS="http://line.example.com http://backup.example.com"
# IPTV_USERNAME=
# IPTV_PASSWORD=
# Optional: IPTV_GROUPS="USA, Sports"  IPTV_FIRST_NUMBER=1000  IPTV_MAX_STREAMS=2
#
# A second account: the same lines starting IPTV2_ (IPTV2_NAME, IPTV2_SERVERS, ...).
EOF
fi
# Files made by older installers don't mention the TMDb key yet.
if ! grep -q TMDB_KEY "$SECRETS"; then
    cat >> "$SECRETS" <<'EOF'

# Posters, ratings and synopses for Movies and Shows: a free key from themoviedb.org
# (Settings > API; the short "API Key" or the long "Read Access Token").
# TMDB_KEY=
EOF
fi
chown root:"$SERVICE_USER" "$SECRETS"
chmod 640 "$SECRETS"

echo "==> Setting up the GarysTV service"
cat > /etc/systemd/system/garystv.service <<EOF
[Unit]
Description=GarysTV engine (live TV, guide, recordings) for the TVs on the home network
After=network-online.target
Wants=network-online.target

[Service]
User=$SERVICE_USER
WorkingDirectory=$APP_DIR
EnvironmentFile=-$SECRETS
ExecStart=/usr/bin/node $APP_DIR/headless.js --data=$DATA_DIR/data --recordings=$RECORDINGS --port=$PORT --update-dir=$DATA_DIR/update --nas-dir=$DATA_DIR/nas
# Stopping lets recordings finish writing first.
KillSignal=SIGTERM
TimeoutStopSec=15
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

# Updates: GarysTV (a limited user) leaves a cue; this root helper does the install.
echo "==> Setting up updates"
install -d -m 755 /usr/local/lib/garystv
install -m 755 "$REPO_DIR/install/update-linux.sh" /usr/local/lib/garystv/update-linux.sh
cat > /etc/systemd/system/garystv-update.service <<EOF
[Unit]
Description=Install the newest GarysTV from GitHub (asked for by GarysTV, Settings > Updates)

[Service]
Type=oneshot
ExecStart=/usr/local/lib/garystv/update-linux.sh
EOF
cat > /etc/systemd/system/garystv-update.path <<EOF
[Unit]
Description=Watch for GarysTV asking to be updated

[Path]
PathExists=$DATA_DIR/update/ready
Unit=garystv-update.service

[Install]
WantedBy=multi-user.target
EOF

# Network storage: GarysTV leaves request.json in its nas folder; this root helper mounts the share.
install -m 755 "$REPO_DIR/install/nas-linux.sh" /usr/local/lib/garystv/nas-linux.sh
cat > /etc/systemd/system/garystv-nas.service <<EOF
[Unit]
Description=Connect network storage for GarysTV recordings (asked for by GarysTV, Settings > Recording)

[Service]
Type=oneshot
ExecStart=/usr/local/lib/garystv/nas-linux.sh
EOF
cat > /etc/systemd/system/garystv-nas.path <<EOF
[Unit]
Description=Watch for GarysTV asking to connect network storage

[Path]
PathExists=$DATA_DIR/nas/request.json
Unit=garystv-nas.service

[Install]
WantedBy=multi-user.target
EOF

if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
    echo "==> Opening firewall port $PORT"
    ufw allow "$PORT/tcp" comment "GarysTV" >/dev/null
fi

systemctl daemon-reload
systemctl enable garystv.service
systemctl enable --now garystv-update.path
systemctl enable --now garystv-nas.path
systemctl restart garystv.service

ip_addr="$(hostname -I | awk '{print $1}')"
up=0
for _ in $(seq 1 30); do
    if node -e "require('http').get('http://127.0.0.1:$PORT/api/ping', (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"; then
        up=1
        break
    fi
    sleep 1
done
if [ "$up" -eq 1 ]; then
    echo
    echo "GarysTV is running and starts automatically on boot."
    echo "  TVs:        the GarysTV app finds it, or enter $ip_addr"
    echo "  Browser:    http://$ip_addr:$PORT/"
    echo "  Logs:       journalctl -u garystv -f"
    echo "  Recordings: $RECORDINGS"
    echo "  IPTV login: sudo nano $SECRETS   then   sudo systemctl restart garystv"
else
    echo
    echo "GarysTV didn't stay up. Recent log:"
    journalctl -u garystv -n 20 --no-pager || true
    exit 1
fi

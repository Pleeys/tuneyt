#!/usr/bin/env bash
# Instalacja TuneYT na Debianie 12 (wersja publiczna).
#
#   bash install.sh                       # aplikacja na http://SERWER:3000
#   DOMAIN=tuneyt.rwxd.pl bash install.sh     # + Caddy z HTTPS na tej domenie (zalecane)
#   PASSWORD=tajne bash install.sh        # strona na hasło zamiast publicznej
#
# Aktualizacja: git pull && bash install.sh
# (DOMAIN i hasło zapamiętują się w .env, nie trzeba ich podawać ponownie).
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_USER="$(id -un)"
ENV_FILE="$APP_DIR/.env"
get_env() { [ -f "$ENV_FILE" ] && grep -E "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true; }
PORT="${PORT:-$(get_env PORT)}"; PORT="${PORT:-3000}"
DOMAIN="${DOMAIN-$(get_env DOMAIN)}"
CACHE_DIR="${CACHE_DIR:-$(get_env CACHE_DIR)}"; CACHE_DIR="${CACHE_DIR:-/var/cache/tuneyt}"

step() { echo; echo "==> $*"; }
set_env() { # set_env KLUCZ WARTOŚĆ – ustawia/podmienia linię w .env
  touch "$ENV_FILE"
  if grep -qE "^$1=" "$ENV_FILE"; then sed -i "s|^$1=.*|$1=$2|" "$ENV_FILE"; else echo "$1=$2" >> "$ENV_FILE"; fi
}

step "Pakiety systemowe (nodejs, ffmpeg)…"
sudo apt-get update -qq
sudo apt-get install -y -qq nodejs ffmpeg curl unzip ca-certificates

step "yt-dlp (najnowsza wersja – ta z apt jest za stara)…"
sudo curl -fsSL https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp
sudo chmod a+rx /usr/local/bin/yt-dlp

step "Deno (yt-dlp potrzebuje runtime'u JS do YouTube)…"
case "$(uname -m)" in
  x86_64) DENO_ARCH=x86_64-unknown-linux-gnu ;;
  aarch64|arm64) DENO_ARCH=aarch64-unknown-linux-gnu ;;
  *) DENO_ARCH="" ; echo "Nieznana architektura $(uname -m) – pomijam Deno" ;;
esac
if [ -n "$DENO_ARCH" ] && ! command -v deno >/dev/null; then
  curl -fsSL "https://github.com/denoland/deno/releases/latest/download/deno-${DENO_ARCH}.zip" -o /tmp/deno.zip
  sudo unzip -o -q /tmp/deno.zip -d /usr/local/bin && rm /tmp/deno.zip
fi

step "Codzienna aktualizacja yt-dlp…"
sudo tee /etc/cron.daily/yt-dlp-update >/dev/null <<'CRON'
#!/bin/sh
/usr/local/bin/yt-dlp -U >/dev/null 2>&1 || true
CRON
sudo chmod +x /etc/cron.daily/yt-dlp-update

# Sprzątanie po starszej wersji (nazwa yt-speed-player)
if [ -f /etc/systemd/system/yt-speed-player.service ]; then
  step "Usuwam starą usługę yt-speed-player…"
  sudo systemctl disable --now -q yt-speed-player || true
  sudo rm -f /etc/systemd/system/yt-speed-player.service
fi
if [ -d /var/cache/yt-speed-player ] && [ ! -e "$CACHE_DIR" ]; then sudo mv /var/cache/yt-speed-player "$CACHE_DIR"; fi
if [ -f /etc/caddy/yt-speed-player.caddy ]; then
  sudo rm -f /etc/caddy/yt-speed-player.caddy
  sudo sed -i '/yt-speed-player\.caddy/d' /etc/caddy/Caddyfile 2>/dev/null || true
fi

step "Katalog na filmy: $CACHE_DIR"
sudo mkdir -p "$CACHE_DIR"
sudo chown "$APP_USER": "$CACHE_DIR"
sudo chmod 755 "$CACHE_DIR"

step "Konfiguracja $ENV_FILE"
[ -f "$ENV_FILE" ] || cp "$APP_DIR/.env.example" "$ENV_FILE"
set_env PORT "$PORT"
set_env CACHE_DIR "$CACHE_DIR"
set_env DOMAIN "$DOMAIN"
# hasło zmieniamy tylko, gdy podano PASSWORD=… (PASSWORD= bez wartości je usuwa)
if [ -n "${PASSWORD+x}" ]; then set_env APP_PASSWORD "$PASSWORD"; fi
PASSWORD="$(get_env APP_PASSWORD)"
grep -qE '^CACHE_MAX_GB=' "$ENV_FILE" || set_env CACHE_MAX_GB 10
if [ -n "$DOMAIN" ]; then set_env HOST 127.0.0.1; set_env TRUST_PROXY 1; else set_env HOST 0.0.0.0; set_env TRUST_PROXY 0; fi

step "Usługa systemd tuneyt…"
sudo tee /etc/systemd/system/tuneyt.service >/dev/null <<UNIT
[Unit]
Description=TuneYT
After=network-online.target
Wants=network-online.target

[Service]
User=$APP_USER
WorkingDirectory=$APP_DIR
ExecStart=/usr/bin/node $APP_DIR/server.js
Environment=PATH=/usr/local/bin:/usr/bin:/bin
UMask=0022
Restart=always
RestartSec=3
Nice=5

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable -q tuneyt
sudo systemctl restart tuneyt

if [ -n "$DOMAIN" ]; then
  step "Caddy (HTTPS) dla $DOMAIN…"
  OTHER="$(sudo ss -ltnpH '( sport = :80 or sport = :443 )' | grep -v caddy || true)"
  if [ -n "$OTHER" ]; then
    echo "!! Porty 80/443 zajmuje już inny program:"
    echo "$OTHER"
    echo "!! Nie instaluję Caddy. Przekieruj $DOMAIN na 127.0.0.1:$PORT w swoim serwerze www (patrz README, sekcja nginx)."
  else
    sudo apt-get install -y -qq caddy
    sudo tee /etc/caddy/tuneyt.caddy >/dev/null <<CADDY
$DOMAIN {
	# Filmy serwuje bezpośrednio Caddy (sendfile, Range) – Node tylko pobiera i liczy waveform.
	@media path_regexp media ^/media/[A-Za-z0-9_-]{11}\.mp4$
	handle @media {
		root * $CACHE_DIR
		uri strip_prefix /media
		header Cache-Control "public, max-age=604800"
		file_server
	}
	handle {
		encode zstd gzip
		reverse_proxy 127.0.0.1:$PORT
	}
}
CADDY
    CF=/etc/caddy/Caddyfile
    if [ ! -f "$CF" ] || grep -q '/usr/share/caddy' "$CF"; then
      # domyślny plik z pakietu – zastępujemy
      echo "import /etc/caddy/tuneyt.caddy" | sudo tee "$CF" >/dev/null
    elif ! grep -q 'tuneyt.caddy' "$CF"; then
      echo "import /etc/caddy/tuneyt.caddy" | sudo tee -a "$CF" >/dev/null
    fi
    sudo caddy validate --config "$CF" --adapter caddyfile >/dev/null
    sudo systemctl enable -q caddy
    sudo systemctl reload caddy || sudo systemctl restart caddy
    if command -v ufw >/dev/null && sudo ufw status | grep -q active; then sudo ufw allow 80,443/tcp >/dev/null; fi
  fi
fi

sleep 1
systemctl --no-pager --lines=3 status tuneyt || true
echo
if [ -n "$DOMAIN" ]; then echo "Gotowe: https://$DOMAIN  (domena musi wskazywać na IP tego serwera)"
else echo "Gotowe: http://$(hostname -f 2>/dev/null || hostname):$PORT"; fi
[ -n "$PASSWORD" ] && echo "Hasło: $PASSWORD (login dowolny)" || echo "Strona publiczna, bez hasła."

# TuneYT

Wklejasz link do YouTube, film się wyświetla i leci normalnie, a ty zmieniasz:

- **tempo** 25–200% (bez zmiany wysokości),
- **wysokość** −12…+12 półtonów, co 0,01 (bez zmiany tempa),
- **pętlę A-B** (przyciski, klawisze A/B albo Shift+przeciągnięcie po waveformie),
- przewijasz po **waveformie** (zoom, klik, przeciąganie jak taśmy).

Ustawienia tempa, wysokości i pętli zapamiętują się osobno dla każdego filmu, a lista ostatnio wczytanych jest prywatna dla każdej przeglądarki. Link `?v=ID` otwiera od razu dany film, więc można go komuś wysłać.

## Jak to działa

Odtwarzacz YouTube osadzony na stronie nie daje dostępu do dźwięku, więc nie da się w nim zmieniać wysokości. Dlatego:

1. Serwer pobiera film przez **yt-dlp** (mp4, domyślnie do 720p) do cache na dysku (raz na film, wspólny dla wszystkich) i liczy waveform przez **ffmpeg**.
2. Przeglądarka odtwarza ten plik w zwykłym `<video>`.
3. **Tempo** zmienia przeglądarka (`playbackRate` z zachowaniem wysokości), więc obraz i dźwięk są zawsze zsynchronizowane.
4. **Wysokość** zmienia phase vocoder w Web Audio (`public/pitch-worklet.js`, opóźnienie ok. 40 ms).

Backend to jeden plik `server.js`, bez zależności npm (Node 18+).

> Pobieranie filmów z YouTube jest niezgodne z regulaminem YouTube. Robisz to na własną odpowiedzialność.

## Uruchomienie lokalnie na Windowsie (najprościej)

1. Rozpakuj zip (prawy klik → „Wyodrębnij wszystkie”), nie uruchamiaj ze środka zipa.
2. Kliknij dwa razy **`start.bat`**. Jeśli Windows pokaże „System Windows ochronił ten komputer”, kliknij „Więcej informacji” → „Uruchom mimo to”.
3. Za pierwszym razem skrypt sam pobierze do folderu `tools` Node.js, yt-dlp, ffmpeg i Deno (ok. 150 MB, minuta lub dwie). Nic się nie instaluje w systemie.
4. Otworzy się przeglądarka na `http://localhost:3000`. Wklejasz link i gotowe.

Żeby wyłączyć, zamknij czarne okno. Kolejne starty trwają kilka sekund (yt-dlp aktualizuje się przy każdym starcie). Lokalnie nie ma hasła i strona jest dostępna tylko z Twojego komputera. Filmy lądują w folderze `cache` (domyślnie maks. 5 GB, najstarsze same się kasują).

## Strona publiczna na serwerze (Debian 12)

### 1. Domena

Dodaj w DNS rekord A, np. `tuneyt.rwxd.pl` → IP serwera. Porty 80 i 443 muszą być otwarte (Caddy sam zrobi certyfikat HTTPS).

### 2. Instalacja

Na serwerze (`ssh -p 1939 tomek@rwxd.pl`):

```bash
sudo apt-get install -y git
git clone https://github.com/TWOJ_LOGIN/tuneyt.git
cd tuneyt
DOMAIN=tuneyt.rwxd.pl bash install.sh
```

Jeśli repo jest prywatne, `git clone` zapyta o login i token (GitHub → Settings → Developer settings → Personal access tokens) albo użyj klucza SSH (`git clone git@github.com:TWOJ_LOGIN/tuneyt.git`).

Gotowe: `https://tuneyt.rwxd.pl`, bez hasła. Skrypt instaluje nodejs, ffmpeg, yt-dlp (+ Deno), Caddy, ustawia usługę `tuneyt` i codzienną aktualizację yt-dlp. Domena i hasło zapisują się w `.env` (poza gitem), więc przy aktualizacji nie trzeba ich podawać.

Bez domeny: `bash install.sh` (strona na `http://rwxd.pl:3000`, ale wtedy zmiana wysokości działa w słabszym trybie awaryjnym). Na hasło: `PASSWORD=tajne DOMAIN=tuneyt.rwxd.pl bash install.sh`.

Jeśli porty 80/443 zajmuje już nginx, skrypt nie ruszy Caddy. Wtedy w nginx dodaj server blok dla domeny z certyfikatem i `location / { proxy_pass http://127.0.0.1:3000; proxy_set_header X-Forwarded-For $remote_addr; }`, a w `.env` ustaw `HOST=127.0.0.1` i `TRUST_PROXY=1`.

### Jak to jest przygotowane na wiele osób

- **Każdy film pobiera się raz.** Jeśli ktoś już wczytał dany film, następna osoba ma go od razu. Gdy dwie osoby wkleją ten sam link naraz, pobieranie i tak idzie jedno.
- **Kolejka.** Naraz pobierają się maks. 2 nowe filmy (żeby YouTube nie zablokował serwera), reszta czeka w kolejce i widzi swoją pozycję.
- **Limity.** Jedna osoba (IP) może wczytać 15 nowych filmów na godzinę, serwer łącznie 120. Filmy z cache się nie liczą.
- **Filmy serwuje Caddy** bezpośrednio z dysku, z obsługą przewijania i cache w przeglądarce. Node tylko pobiera i liczy waveform.
- **Tempo i wysokość liczy przeglądarka** każdego użytkownika, więc serwer nie robi nic przy odtwarzaniu.
- **Sprzątanie.** Filmy leżą w `/var/cache/tuneyt`, maks. 10 GB; najdawniej oglądane kasują się same.
- **Ograniczenia:** maks. 720p i 3 godziny, bez transmisji na żywo.

Wszystko zmienisz w `.env` (opis w `.env.example`), potem `sudo systemctl restart tuneyt`.

### Ile to wytrzyma

Wąskim gardłem jest łącze serwera, nie procesor. Film 720p to ok. 2–3 Mbit/s na osobę, a przeglądarka pobiera go szybciej niż w czasie rzeczywistym, potem przestaje. Przy łączu 100 Mbit/s to spokojnie kilkadziesiąt osób oglądających naraz, przy 1 Gbit/s kilkaset. `MAX_HEIGHT=480` mniej więcej połowi transfer. Nowy film wczytuje się zwykle 10–30 s (zależy od YouTube), kolejne wejścia na ten sam film są natychmiastowe. Na dysku 720p to ok. 15–20 MB na minutę filmu, więc 10 GB to kilkaset piosenek.

Największe ryzyko to YouTube: przy dużej liczbie pobrań z jednego IP potrafi żądać logowania („Sign in to confirm you're not a bot”). Wtedy pomagają cookies (niżej) i niższe limity. Pobieranie z YouTube jest też niezgodne z jego regulaminem, co przy stronie publicznej ma większe znaczenie niż przy prywatnej.

## Obsługa

```bash
sudo systemctl status tuneyt     # stan
journalctl -u tuneyt -f           # logi
sudo systemctl restart tuneyt     # restart (np. po zmianie .env)
```

Aktualizacja do nowej wersji:

```bash
cd ~/tuneyt && git pull && bash install.sh
```

### Gdy pobieranie nie działa

- `Sign in to confirm you're not a bot`: YouTube blokuje IP serwera. Wyeksportuj cookies z przeglądarki, w której jesteś zalogowany (rozszerzenie „Get cookies.txt LOCALLY”), wgraj jako `~/tuneyt/cookies.txt` i dodaj do `.env` linię `YTDLP_COOKIES=/home/tomek/tuneyt/cookies.txt`.
- Inne błędy yt-dlp: `sudo yt-dlp -U`, potem spróbuj ponownie.
- Ręczny test: `yt-dlp -F https://youtu.be/dQw4w9WgXcQ`.

## Skróty klawiszowe

Spacja: play/pauza · ←/→: 5 s · ↑/↓: tempo ±5% · A / B: punkty pętli · L: pętla wł./wył. · Ctrl+kółko na waveformie: zoom

## Konfiguracja (`.env`)

Patrz `.env.example`: port, hasło, limit cache w GB, maks. rozdzielczość i długość filmu, cookies, dodatkowe argumenty yt-dlp.

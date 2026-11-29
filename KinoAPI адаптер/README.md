# Серверный адаптер KinoAPI v2 (без TMDB)

Эта версия адаптера полностью исключает любые обращения к `api.themoviedb.org` и `image.tmdb.org`:

- В качестве обложек и постеров используются **только зеркала Кинопоиска (`kinopoiskapiunofficial.tech`) и Яндекса (`avatars.mds.yandex.net`)**.
- Если в ответе Kino API пришла ссылка на `image.tmdb.org`, адаптер автоматически отбрасывает её и подставляет постер по Кинопоиску (`kpId`).
- Встроенный маршрут `/t/p/*` перехватывает любые относительные запросы картинок и отдаёт локальную SVG-заглушку без выхода на `image.tmdb.org`.

## 1. Установка на Ubuntu (без Docker)

```bash
rm -rf /tmp/customplugins# Установите Node.js 18+ (если ещё не установлен)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# Склонируйте файлы
cd /opt
git clone --filter=blob:none --no-checkout https://github.com/crazym00n/customplugins /tmp/customplugins
cd /tmp/customplugins
git sparse-checkout init --cone
git sparse-checkout set "KinoAPI адаптер"
git checkout
mkdir -p /opt/kinoapi-adapter
cp -a "/tmp/customplugins/KinoAPI адаптер/." /opt/kinoapi-adapter/
rm -rf /tmp/customplugins

# Установите зависимости и задайте API-ключ
sudo npm install --omit=dev
sudo cp .env .env
sudo nano .env   # Впишите ваш KINOAPI_TOKEN
```

## 2. Запуск как systemd-сервис

```bash
sudo mv /opt/kinoapi-adapter/kinoapi-adapter.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now kinoapi-adapter
sudo systemctl status kinoapi-adapter
```

## 3. Настройка Lampac NextGen (`init.conf`)

Отключите внешний прокси (если включен) для TMDB и направьте модуль TMDB на локальный адаптер:

```json
"tmdb": {
  "enable": true,
  "useproxy": false,
  "proxy_img": false,
  "APIUri": "http://127.0.0.1:3005",
  "cache_api": 60,
  "cache_img": 10080,
  "api_key": "local_kinoapi"
}
```

Перезапустите Lampac:

```bash
sudo systemctl restart lampac
```

*(Опционально) Для полной изоляции на уровне ОС добавьте в `/etc/hosts`:*

```text
127.0.0.1 api.themoviedb.org
127.0.0.1 image.tmdb.org
```

## 4. Проверка

```bash
curl -s "http://127.0.0.1:3005/3/movie/550?language=ru-RU" | grep poster_path
```

В ответе должен вернуться URL вида `https://kinopoiskapiunofficial.tech/images/posters/kp/361.jpg` без упоминания `tmdb.org`.

Откройте Lampac и попробуйте найти любую карточку фильма. Если нашел - вы великолепны :)

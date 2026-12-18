# 🍕 Pizza Ordering — один клік (Railway)

Готовий проєкт сайту замовлення піци: меню з фото, кошик, замовлення в Telegram-групу,
кнопки «Прийнято / Готово», ETA (15 хв на піцу), обідня перерва, акції, борд активних
замовлень, відповідь клієнту на коментар, адмінка, QR-код.

## Швидкий старт (один клік)

1. Створи бота в **@BotFather** → отримай токен.
2. Створи Telegram-групу, додай бота в неї, візьми `chat_id` (напр. `-1001234567890`).
3. У **Railway** → Project Settings → Tokens створи **Project Token** (`rlwy_proj_...`).
4. Скопіюй `.env.example` → `.env` і заповни `RAILWAY_TOKEN`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`.
5. Запусти:

```bash
./deploy.sh
```

Скрипт сам:
- знайде/створить сервіс у Railway
- створить том `/app/data` і домен
- пропише змінні оточення (токени, `ADMIN_TOKEN`, `PREP_MINUTES`, дані закладу)
- задеплоїть код (`railway up`)
- дочекається `/healthz`
- встановить Telegram webhook
- виведе посилання на сайт, адмінку й `ADMIN_TOKEN`

Приклад `.env`:

```env
RAILWAY_TOKEN=rlwy_proj_...
TELEGRAM_BOT_TOKEN=123456789:AA...
TELEGRAM_CHAT_ID=-1001234567890
SERVICE_NAME=pizza-order
STORE_NAME=Наша піцерія
STORE_ADDRESS=м. Київ, вул. Хрещатик, 1
STORE_HOURS=Щодня 10:00–21:00
```

## Що можна налаштувати

| Змінна | Призначення |
|---|---|
| `SERVICE_NAME` | назва сервісу в Railway (за замовчуванням `pizza-order`) |
| `ENV_NAME` | environment (за замовчуванням `production`) |
| `PROJECT_ID` | обов'язково для account-токена |
| `STORE_NAME`, `STORE_ADDRESS`, `STORE_HOURS` | дані закладу (перезаписують `menu.json → store`) |
| `PREP_MINUTES` | хвилин на одну піцу (за замовчуванням 15) |
| `ADMIN_TOKEN` | пароль до `/admin` (якщо порожній — згенерується) |
| `MENU_FILE` | шлях до свого `menu.json` |
| `IMAGES_DIR` | тека з фото (`*.webp|png|jpg`) → копіюються в `public/img` |
| `DRY=1` | перевірка без створення/деплою |

## Своє меню

`menu.json`:

```json
{
  "store": { "name": "...", "address": "...", "hours": "..." },
  "pizzas": [
    {
      "id": "pepperoni",
      "name": "Пепероні",
      "weight": 450,
      "price": 139,
      "ingredients": "Соус, сир, пепероні…",
      "image": "/img/pepperoni.webp",
      "group": "Піца"
    }
  ]
}
```

Акція на позицію:

```json
"promo": { "price": 99, "from": "2026-12-18", "to": "2026-12-31" }
```

Ціна сама вмикається/вимикається за київською датою.

## Після деплою

- Додай бота в групу (якщо ще не додав).
- Зроби тестове замовлення на сайті — картка має прийти в групу.
- Зайди в адмінку: `https://<домен>/admin?token=<ADMIN_TOKEN>`.
- Закріпити борд активних замовлень: бот має бути адміном із правом «Закріплювати повідомлення» **або**
  закріпи повідомлення «Активні замовлення» вручну.

## Безпека

- Секрети тільки в env / `.env` (не комітити `.env` у git).
- Після продажу/передачі клієнту зміни `ADMIN_TOKEN`, токен бота (BotFather `/revoke`) і Railway-токени.
- Бекапи SQLite: файл `data/orders.db` на томі `/app/data`.

## Примітка

У цій теці — демо-меню та фото. Для нового клієнта заміни `menu.json`
та фото на його власні (через `MENU_FILE` / `IMAGES_DIR` або вручну).

# FoodLoop backend

Node.js + Express + SQLite server with menu, restaurants, orders, Razorpay payments and an admin API.

## Files

| File | Purpose |
| --- | --- |
| `package.json` | Dependencies and start scripts |
| `.env.example` | Settings template. Copy to `.env` and fill in |
| `db.js` | Database schema, sample data on first run, admin account creation |
| `server.js` | All API routes |

## Run it locally

1. Install Node.js 20.6 or later.
2. In this folder, run `npm install`.
3. Copy `.env.example` to `.env` and fill in every value. Use a strong `ADMIN_PASSWORD`.
4. Run `npm start`. The server starts on http://localhost:3000.

On the first start it creates the database, adds sample restaurants and menu items, and creates the admin account.

## API summary

**Public**
- `GET /api/restaurants`: all restaurants with open or closed status
- `GET /api/menu`: available items from open restaurants, prices in paise
- `POST /api/orders`: place an order. Body: `customer_name`, `phone`, `address`, `payment_method` (`cod` or `razorpay`), `lines` (`[{item_id, qty}]`). Prices are read from the database, not from the request.
- `POST /api/orders/verify`: confirm a Razorpay payment using its signature
- `GET /api/orders/track/:token`: order status for the customer

**Admin** (send `Authorization: Bearer <token>`)
- `POST /api/admin/login`: returns a token valid for 8 hours
- `GET /api/admin/stats`: dashboard figures
- `GET /api/admin/orders?status=`: list orders with their lines
- `PATCH /api/admin/orders/:id`: move to the next stage, for example `{"status":"Preparing"}`
- `GET|POST /api/admin/restaurants`, `PATCH|DELETE /api/admin/restaurants/:id`
- `GET|POST /api/admin/items`, `PATCH|DELETE /api/admin/items/:id`

Money is always in paise: ₹189 is `18900`.

## Before going live

1. **Razorpay:** create an account, complete KYC, and use test keys until everything works. Switch to `rzp_live_` keys only after launch.
2. **Front ends:** the customer app and admin panel still use sample data. They need to call these endpoints. The customer app loads Razorpay Checkout in the browser and sends the result to `/api/orders/verify`.
3. **Hosting:** Render, Railway or a VPS. SQLite needs a persistent disk, and `DB_PATH` must point to it.
4. **HTTPS:** required for payments and for the admin sign-in.
5. **Security hardening still to add:** rate limiting on `/api/admin/login`, a helmet security header package, and Razorpay webhooks as a backup if a customer closes the browser after paying.
6. **Legal:** the terms, privacy policy, refund and contact details must be written for your business.
7. **Restaurants and menu:** replace the sample data through the admin API once your partners are confirmed.

## Checks

- `npm run check` confirms the code has no syntax errors. It does not run the server.
- Test a payment with Razorpay's test cards before taking real money.

const express = require('express');
const crypto = require('crypto');
const path = require('path');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const Razorpay = require('razorpay');
const db = require('./db');

if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  throw new Error('Set JWT_SECRET (32+ characters) in .env before starting.');
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const STATUSES = ['New', 'Preparing', 'Out for delivery', 'Delivered'];
const DELIVERY_PAISE = 3000; // ₹30
const FREE_DELIVERY_OVER_PAISE = 50000; // ₹500

const rzp =
  process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET
    ? new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET })
    : null;

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const fail = (res, code, msg) => res.status(code).json({ error: msg });
const isId = (v) => Number.isInteger(v) && v > 0;
const str = (v, max) => (typeof v === 'string' && v.trim().length > 0 && v.trim().length <= max ? v.trim() : null);
const safeEqual = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
const one = (sql, ...args) => db.prepare(sql).get(...args).n;

function requireAdmin(req, res, next) {
  const h = req.headers.authorization || '';
  try {
    req.admin = jwt.verify(h.startsWith('Bearer ') ? h.slice(7) : '', process.env.JWT_SECRET);
    next();
  } catch {
    fail(res, 401, 'Please sign in');
  }
}

// ---------- Public: menu and restaurants ----------

app.get('/api/restaurants', (req, res) => {
  const rows = db.prepare('SELECT id, name, cuisine, open FROM restaurants ORDER BY name').all();
  res.json(rows.map((r) => ({ ...r, open: !!r.open })));
});

app.get('/api/menu', (req, res) => {
  res.json(
    db
      .prepare(
        `SELECT i.id, i.name, i.category, i.price_paise, i.emoji,
                r.id AS restaurant_id, r.name AS restaurant_name
         FROM items i JOIN restaurants r ON r.id = i.restaurant_id
         WHERE i.available = 1 AND r.open = 1
         ORDER BY r.name, i.name`
      )
      .all()
  );
});

// ---------- Public: orders and payments ----------

// Prices always come from the database, never from the browser.
function priceLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > 30) {
    return { error: 'Add between 1 and 30 items' };
  }
  const merged = new Map();
  for (const l of lines) {
    const id = Number(l.item_id);
    const qty = Number(l.qty);
    if (!isId(id) || !Number.isInteger(qty) || qty < 1 || qty > 20) {
      return { error: 'Invalid item or quantity' };
    }
    merged.set(id, (merged.get(id) || 0) + qty);
  }
  const ids = [...merged.keys()];
  const rows = db
    .prepare(
      `SELECT i.id, i.name, i.price_paise, i.available, r.open
       FROM items i JOIN restaurants r ON r.id = i.restaurant_id
       WHERE i.id IN (${ids.map(() => '?').join(',')})`
    )
    .all(...ids);
  if (rows.length !== ids.length) return { error: 'Some items are no longer on the menu' };

  let subtotal = 0;
  const out = [];
  for (const r of rows) {
    if (!r.available || !r.open) return { error: `${r.name} is not available right now` };
    const qty = merged.get(r.id);
    subtotal += r.price_paise * qty;
    out.push({ item_id: r.id, name: r.name, qty, unit_price_paise: r.price_paise });
  }
  const fee = subtotal >= FREE_DELIVERY_OVER_PAISE ? 0 : DELIVERY_PAISE;
  return { lines: out, subtotal, fee, total: subtotal + fee };
}

app.post(
  '/api/orders',
  wrap(async (req, res) => {
    const b = req.body || {};
    const name = str(b.customer_name, 80);
    const address = str(b.address, 300);
    const phone = typeof b.phone === 'string' ? b.phone.replace(/\s+/g, '') : '';
    const method = b.payment_method;

    if (!name || !address) return fail(res, 400, 'Name and address are required');
    if (!/^\+?[0-9]{8,15}$/.test(phone)) return fail(res, 400, 'Enter a valid phone number');
    if (method !== 'cod' && method !== 'razorpay') return fail(res, 400, 'Choose a payment method');

    const priced = priceLines(b.lines);
    if (priced.error) return fail(res, 400, priced.error);
    if (method === 'razorpay' && !rzp) {
      return fail(res, 503, 'Online payment is not set up yet. Please choose cash on delivery.');
    }

    const token = crypto.randomUUID();
    const status = method === 'cod' ? 'New' : 'Awaiting payment';
    const paymentStatus = method === 'cod' ? 'cod' : 'pending';

    const orderId = db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO orders (tracking_token, customer_name, phone, address, subtotal_paise, fee_paise,
                               total_paise, payment_method, payment_status, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(token, name, phone, address, priced.subtotal, priced.fee, priced.total, method, paymentStatus, status);
      const addLine = db.prepare(
        'INSERT INTO order_lines (order_id, item_id, name, qty, unit_price_paise) VALUES (?, ?, ?, ?, ?)'
      );
      for (const l of priced.lines) addLine.run(info.lastInsertRowid, l.item_id, l.name, l.qty, l.unit_price_paise);
      return info.lastInsertRowid;
    })();

    if (method === 'cod') return res.status(201).json({ tracking_token: token, status });

    const rp = await rzp.orders.create({ amount: priced.total, currency: 'INR', receipt: 'FL-' + orderId });
    db.prepare('UPDATE orders SET razorpay_order_id = ? WHERE id = ?').run(rp.id, orderId);
    res.status(201).json({
      tracking_token: token,
      status,
      razorpay: { key_id: process.env.RAZORPAY_KEY_ID, order_id: rp.id, amount: priced.total, currency: 'INR' },
    });
  })
);

// Called by the browser after Razorpay Checkout succeeds. The signature proves the payment is genuine.
app.post(
  '/api/orders/verify',
  wrap(async (req, res) => {
    if (!rzp) return fail(res, 503, 'Online payment is not set up');
    const b = req.body || {};
    const o = db.prepare('SELECT * FROM orders WHERE tracking_token = ?').get(String(b.tracking_token || ''));
    if (!o || !o.razorpay_order_id || o.razorpay_order_id !== b.razorpay_order_id) {
      return fail(res, 404, 'Order not found');
    }
    if (o.payment_status === 'paid') return res.json({ status: o.status });

    const expected = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${b.razorpay_order_id}|${b.razorpay_payment_id}`)
      .digest('hex');
    if (!safeEqual(expected, String(b.razorpay_signature || ''))) {
      return fail(res, 400, 'Payment could not be verified');
    }

    db.prepare(
      "UPDATE orders SET payment_status = 'paid', status = 'New', razorpay_payment_id = ? WHERE id = ?"
    ).run(String(b.razorpay_payment_id), o.id);
    res.json({ status: 'New' });
  })
);

app.get('/api/orders/track/:token', (req, res) => {
  const o = db
    .prepare('SELECT status, total_paise, created_at FROM orders WHERE tracking_token = ?')
    .get(req.params.token);
  if (!o) return fail(res, 404, 'Order not found');
  res.json(o);
});

// ---------- Admin: sign in ----------

app.post(
  '/api/admin/login',
  wrap(async (req, res) => {
    const username = str(req.body?.username, 64);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const row = username ? db.prepare('SELECT * FROM admins WHERE username = ?').get(username) : null;
    const good = row && (await bcrypt.compare(password, row.password_hash));
    if (!good) return fail(res, 401, 'Incorrect username or password');
    const token = jwt.sign({ sub: row.id, u: row.username }, process.env.JWT_SECRET, { expiresIn: '8h' });
    res.json({ token });
  })
);

// ---------- Admin: dashboard and orders ----------

app.get('/api/admin/stats', requireAdmin, (req, res) => {
  res.json({
    orders_today: one("SELECT COUNT(*) AS n FROM orders WHERE date(created_at) = date('now')"),
    revenue_today_paise: one(
      "SELECT COALESCE(SUM(total_paise), 0) AS n FROM orders WHERE date(created_at) = date('now') AND payment_status IN ('paid', 'cod')"
    ),
    waiting: one("SELECT COUNT(*) AS n FROM orders WHERE status = 'New'"),
    items_available: one('SELECT COUNT(*) AS n FROM items WHERE available = 1'),
    items_total: one('SELECT COUNT(*) AS n FROM items'),
    restaurants_open: one('SELECT COUNT(*) AS n FROM restaurants WHERE open = 1'),
    restaurants_total: one('SELECT COUNT(*) AS n FROM restaurants'),
  });
});

app.get('/api/admin/orders', requireAdmin, (req, res) => {
  const status = req.query.status;
  const filter = status && status !== 'All' ? 'WHERE status = ?' : '';
  const orders = db
    .prepare(`SELECT * FROM orders ${filter} ORDER BY id DESC LIMIT 200`)
    .all(...(filter ? [status] : []));
  const lines = db.prepare('SELECT item_id, name, qty, unit_price_paise FROM order_lines WHERE order_id = ?');
  res.json(orders.map((o) => ({ ...o, lines: lines.all(o.id) })));
});

// Orders move one stage forward at a time, and online orders only after payment is confirmed.
app.patch('/api/admin/orders/:id', requireAdmin, (req, res) => {
  const o = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(req.params.id));
  if (!o) return fail(res, 404, 'Order not found');
  const i = STATUSES.indexOf(o.status);
  if (i < 0 || i >= STATUSES.length - 1) return fail(res, 409, 'This order cannot move further');
  if (req.body?.status !== STATUSES[i + 1]) return fail(res, 400, 'Next status must be ' + STATUSES[i + 1]);
  if (o.payment_method === 'razorpay' && o.payment_status !== 'paid') {
    return fail(res, 409, 'Payment is not confirmed yet');
  }
  db.prepare('UPDATE orders SET status = ? WHERE id = ?').run(STATUSES[i + 1], o.id);
  res.json({ status: STATUSES[i + 1] });
});

// ---------- Admin: restaurants ----------

const restaurantExists = (id) => !!db.prepare('SELECT 1 FROM restaurants WHERE id = ?').get(id);

app.get('/api/admin/restaurants', requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM restaurants ORDER BY name').all());
});

app.post('/api/admin/restaurants', requireAdmin, (req, res) => {
  const name = str(req.body?.name, 120);
  const cuisine = str(req.body?.cuisine, 60) || '';
  if (!name) return fail(res, 400, 'Name is required');
  const info = db.prepare('INSERT INTO restaurants (name, cuisine, open) VALUES (?, ?, 1)').run(name, cuisine);
  res.status(201).json({ id: info.lastInsertRowid });
});

app.patch('/api/admin/restaurants/:id', requireAdmin, (req, res) => {
  const cur = db.prepare('SELECT * FROM restaurants WHERE id = ?').get(Number(req.params.id));
  if (!cur) return fail(res, 404, 'Restaurant not found');
  const b = req.body || {};
  const name = b.name !== undefined ? str(b.name, 120) : cur.name;
  const cuisine = b.cuisine !== undefined ? str(b.cuisine, 60) || '' : cur.cuisine;
  const open = typeof b.open === 'boolean' ? (b.open ? 1 : 0) : cur.open;
  if (!name) return fail(res, 400, 'Name is required');
  db.prepare('UPDATE restaurants SET name = ?, cuisine = ?, open = ? WHERE id = ?').run(name, cuisine, open, cur.id);
  res.json({ ok: true });
});

app.delete('/api/admin/restaurants/:id', requireAdmin, (req, res) => {
  try {
    db.prepare('DELETE FROM restaurants WHERE id = ?').run(Number(req.params.id));
  } catch {
    return fail(res, 409, 'Remove or move its menu items first');
  }
  res.json({ ok: true });
});

// ---------- Admin: menu items ----------

function itemInput(b) {
  const name = str(b.name, 120);
  const price = Number(b.price_paise);
  const rid = Number(b.restaurant_id);
  if (!name || !Number.isInteger(price) || price < 0 || !isId(rid)) return null;
  return {
    name,
    category: str(b.category, 60) || '',
    price_paise: price,
    restaurant_id: rid,
    emoji: str(b.emoji, 8) || '🍽️',
  };
}

app.get('/api/admin/items', requireAdmin, (req, res) => {
  res.json(db.prepare('SELECT * FROM items ORDER BY id').all());
});

app.post('/api/admin/items', requireAdmin, (req, res) => {
  const d = itemInput(req.body || {});
  if (!d) return fail(res, 400, 'Name, price in paise and restaurant are required');
  if (!restaurantExists(d.restaurant_id)) return fail(res, 400, 'Restaurant not found');
  const info = db
    .prepare(
      'INSERT INTO items (restaurant_id, name, category, price_paise, emoji, available) VALUES (?, ?, ?, ?, ?, 1)'
    )
    .run(d.restaurant_id, d.name, d.category, d.price_paise, d.emoji);
  res.status(201).json({ id: info.lastInsertRowid });
});

app.patch('/api/admin/items/:id', requireAdmin, (req, res) => {
  const cur = db.prepare('SELECT * FROM items WHERE id = ?').get(Number(req.params.id));
  if (!cur) return fail(res, 404, 'Item not found');
  const b = req.body || {};
  const d = itemInput({ ...cur, ...b });
  if (!d) return fail(res, 400, 'Invalid item details');
  if (!restaurantExists(d.restaurant_id)) return fail(res, 400, 'Restaurant not found');
  const available = typeof b.available === 'boolean' ? (b.available ? 1 : 0) : cur.available;
  db.prepare(
    'UPDATE items SET restaurant_id = ?, name = ?, category = ?, price_paise = ?, emoji = ?, available = ? WHERE id = ?'
  ).run(d.restaurant_id, d.name, d.category, d.price_paise, d.emoji, available, cur.id);
  res.json({ ok: true });
});

app.delete('/api/admin/items/:id', requireAdmin, (req, res) => {
  try {
    db.prepare('DELETE FROM items WHERE id = ?').run(Number(req.params.id));
  } catch {
    return fail(res, 409, 'This item appears in past orders. Mark it unavailable instead.');
  }
  res.json({ ok: true });
});

// ---------- Errors ----------

app.use((req, res) => fail(res, 404, 'Not found'));

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') return fail(res, 400, 'Invalid request body');
  console.error(err);
  fail(res, 500, 'Something went wrong');
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`FoodLoop server running on port ${PORT}`));

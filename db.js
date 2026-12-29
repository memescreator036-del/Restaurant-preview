const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const bcrypt = require('bcryptjs');

// All money is stored in paise (1 rupee = 100 paise) to avoid rounding errors.
const dbPath = process.env.DB_PATH || './data/foodloop.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS restaurants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  cuisine TEXT NOT NULL DEFAULT '',
  open INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  price_paise INTEGER NOT NULL CHECK (price_paise >= 0),
  emoji TEXT NOT NULL DEFAULT '🍽️',
  available INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tracking_token TEXT UNIQUE NOT NULL,
  customer_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  address TEXT NOT NULL,
  subtotal_paise INTEGER NOT NULL,
  fee_paise INTEGER NOT NULL,
  total_paise INTEGER NOT NULL,
  payment_method TEXT NOT NULL,
  payment_status TEXT NOT NULL,
  status TEXT NOT NULL,
  razorpay_order_id TEXT,
  razorpay_payment_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS order_lines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES items(id),
  name TEXT NOT NULL,
  qty INTEGER NOT NULL,
  unit_price_paise INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS admins (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL
);
`);

// First run only: add sample restaurants and menu so the app has content to show.
if (db.prepare('SELECT COUNT(*) AS n FROM restaurants').get().n === 0) {
  const restaurants = [
    ['Burger House', 'Burgers', 1],
    ['Oven & Crust', 'Pizza', 1],
    ['Noodle Lab', 'Noodles', 1],
    ['Sakura Kitchen', 'Sushi', 1],
    ['Roll House', 'Wraps', 0],
    ['Theobroma', 'Desserts', 1],
  ];
  const items = [
    [1, 'Classic Burger', 'Burgers', 18900, '🍔'],
    [2, 'Loaded Cheese Pizza', 'Pizza', 24900, '🍕'],
    [3, 'Creamy Noodle Bowl', 'Noodles', 16900, '🍜'],
    [4, 'Fresh Sushi Platter', 'Sushi', 29900, '🍣'],
    [5, 'Paneer Wrap', 'Wraps', 13900, '🌯'],
    [6, 'Red Velvet Cake', 'Desserts', 14900, '🍰'],
  ];
  db.transaction(() => {
    const addR = db.prepare('INSERT INTO restaurants (name, cuisine, open) VALUES (?, ?, ?)');
    restaurants.forEach((r) => addR.run(...r));
    const addI = db.prepare(
      'INSERT INTO items (restaurant_id, name, category, price_paise, emoji) VALUES (?, ?, ?, ?, ?)'
    );
    items.forEach(([rid, name, cat, price, emoji]) => addI.run(rid, name, cat, price, emoji));
  })();
}

// First run only: create the admin account from environment variables.
if (db.prepare('SELECT COUNT(*) AS n FROM admins').get().n === 0) {
  const user = process.env.ADMIN_USERNAME;
  const pass = process.env.ADMIN_PASSWORD;
  if (!user || !pass || pass.length < 10) {
    throw new Error('Set ADMIN_USERNAME and ADMIN_PASSWORD (10+ characters) in .env before the first start.');
  }
  db.prepare('INSERT INTO admins (username, password_hash) VALUES (?, ?)').run(
    user,
    bcrypt.hashSync(pass, 12)
  );
}

module.exports = db;

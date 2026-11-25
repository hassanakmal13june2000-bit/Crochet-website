// server.js — Hook & Hearth backend
// Plain Node.js (no npm install required). Run with: node server.js

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

function sendJSON(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function orderNumber() {
  const rand = crypto.randomBytes(3).toString('hex').toUpperCase();
  return 'HH-' + Date.now().toString().slice(-6) + '-' + rand;
}

function getProductOr404(id, res) {
  const p = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
  if (!p) {
    sendJSON(res, 404, { error: 'Product not found' });
    return null;
  }
  return p;
}

function cartWithProducts(cartId) {
  const rows = db.prepare(`
    SELECT ci.product_id AS id, ci.qty AS qty,
           p.name AS name, p.price AS price, p.color AS color,
           p.pattern AS pattern, p.category AS category, p.stock AS stock
    FROM cart_items ci
    JOIN products p ON p.id = ci.product_id
    WHERE ci.cart_id = ?
    ORDER BY ci.id ASC
  `).all(cartId);
  const subtotal = rows.reduce((sum, r) => sum + r.price * r.qty, 0);
  return { items: rows, subtotal: Math.round(subtotal * 100) / 100 };
}

async function handleApi(req, res, pathname, query) {
  // ----- PRODUCTS -----
  if (pathname === '/api/products' && req.method === 'GET') {
    let sql = 'SELECT * FROM products';
    const params = [];
    if (query.get('category')) {
      sql += ' WHERE category = ?';
      params.push(query.get('category'));
    }
    sql += ' ORDER BY id ASC';
    const rows = db.prepare(sql).all(...params);
    return sendJSON(res, 200, rows);
  }

  const productMatch = pathname.match(/^\/api\/products\/(\d+)$/);
  if (productMatch && req.method === 'GET') {
    const p = getProductOr404(Number(productMatch[1]), res);
    if (!p) return;
    return sendJSON(res, 200, p);
  }

  // ----- CART -----
  if (pathname === '/api/cart' && req.method === 'GET') {
    const cartId = query.get('cartId');
    if (!cartId) return sendJSON(res, 400, { error: 'cartId is required' });
    return sendJSON(res, 200, cartWithProducts(cartId));
  }

  if (pathname === '/api/cart' && req.method === 'POST') {
    const body = await readBody(req).catch(() => null);
    if (!body || !body.cartId || !body.productId) {
      return sendJSON(res, 400, { error: 'cartId and productId are required' });
    }
    const product = getProductOr404(Number(body.productId), res);
    if (!product) return;
    const qty = Math.max(1, Number(body.qty) || 1);
    const existing = db.prepare('SELECT * FROM cart_items WHERE cart_id = ? AND product_id = ?')
      .get(body.cartId, product.id);
    if (existing) {
      db.prepare('UPDATE cart_items SET qty = qty + ? WHERE id = ?').run(qty, existing.id);
    } else {
      db.prepare('INSERT INTO cart_items (cart_id, product_id, qty) VALUES (?, ?, ?)')
        .run(body.cartId, product.id, qty);
    }
    return sendJSON(res, 200, cartWithProducts(body.cartId));
  }

  if (pathname === '/api/cart/item' && req.method === 'PUT') {
    const body = await readBody(req).catch(() => null);
    if (!body || !body.cartId || !body.productId) {
      return sendJSON(res, 400, { error: 'cartId and productId are required' });
    }
    const qty = Number(body.qty);
    if (!qty || qty < 1) {
      db.prepare('DELETE FROM cart_items WHERE cart_id = ? AND product_id = ?')
        .run(body.cartId, body.productId);
    } else {
      db.prepare('UPDATE cart_items SET qty = ? WHERE cart_id = ? AND product_id = ?')
        .run(qty, body.cartId, body.productId);
    }
    return sendJSON(res, 200, cartWithProducts(body.cartId));
  }

  if (pathname === '/api/cart/item' && req.method === 'DELETE') {
    const cartId = query.get('cartId');
    const productId = query.get('productId');
    if (!cartId || !productId) return sendJSON(res, 400, { error: 'cartId and productId are required' });
    db.prepare('DELETE FROM cart_items WHERE cart_id = ? AND product_id = ?').run(cartId, productId);
    return sendJSON(res, 200, cartWithProducts(cartId));
  }

  // ----- CHECKOUT -----
  if (pathname === '/api/checkout' && req.method === 'POST') {
    const body = await readBody(req).catch(() => null);
    if (!body || !body.cartId || !body.name || !body.email || !body.address || !body.city) {
      return sendJSON(res, 400, { error: 'Missing required checkout fields' });
    }
    const cart = cartWithProducts(body.cartId);
    if (cart.items.length === 0) {
      return sendJSON(res, 400, { error: 'Cart is empty' });
    }
    const number = orderNumber();
    const insertOrder = db.prepare(`
      INSERT INTO orders (order_number, name, email, phone, address, city, notes, total)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = insertOrder.run(
      number, body.name, body.email, body.phone || '', body.address, body.city, body.notes || '', cart.subtotal
    );
    const orderId = result.lastInsertRowid;
    const insertItem = db.prepare(`
      INSERT INTO order_items (order_id, product_id, name, price, qty) VALUES (?, ?, ?, ?, ?)
    `);
    for (const item of cart.items) {
      insertItem.run(orderId, item.id, item.name, item.price, item.qty);
      db.prepare('UPDATE products SET stock = MAX(0, stock - ?) WHERE id = ?').run(item.qty, item.id);
    }
    db.prepare('DELETE FROM cart_items WHERE cart_id = ?').run(body.cartId);
    return sendJSON(res, 200, { orderId, orderNumber: number, total: cart.subtotal });
  }

  const orderMatch = pathname.match(/^\/api\/orders\/(\d+)$/);
  if (orderMatch && req.method === 'GET') {
    const order = db.prepare('SELECT * FROM orders WHERE id = ?').get(Number(orderMatch[1]));
    if (!order) return sendJSON(res, 404, { error: 'Order not found' });
    const items = db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(order.id);
    return sendJSON(res, 200, { ...order, items });
  }

  sendJSON(res, 404, { error: 'Not found' });
}

function serveStatic(req, res, pathname) {
  let filePath = pathname === '/' ? '/index.html' : pathname;
  filePath = path.join(PUBLIC_DIR, filePath);

  // Prevent path traversal outside PUBLIC_DIR
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      fs.readFile(path.join(PUBLIC_DIR, '404.html'), (err2, data2) => {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(err2 ? '404 Not Found' : data2);
      });
      return;
    }
    const ext = path.extname(filePath);
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, 'http://' + req.headers.host);
  const pathname = decodeURIComponent(parsedUrl.pathname);

  if (pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, pathname, parsedUrl.searchParams);
    } catch (err) {
      console.error(err);
      sendJSON(res, 500, { error: 'Internal server error' });
    }
    return;
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, () => {
  console.log('');
  console.log('  🧶  Hook & Hearth is running!');
  console.log('  Open http://localhost:' + PORT + ' in your browser.');
  console.log('');
});

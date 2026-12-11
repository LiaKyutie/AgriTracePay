// AgriTracePay backend: Express + SQLite + JWT. Ledger = hash-chained checkpoint records (test network, mock mPHP token).
const express = require('express'), { DatabaseSync } = require('node:sqlite'), bcrypt = require('bcryptjs'),
  jwt = require('jsonwebtoken'), crypto = require('crypto'), QR = require('qrcode'), path = require('path'), fs = require('fs');
const UP = path.join(__dirname, 'uploads'); fs.mkdirSync(UP, { recursive: true }); // photos live here
const SECRET = process.env.JWT_SECRET || 'agritracepay-dev-secret';
if (!process.env.JWT_SECRET) console.warn('Note: using the built-in dev JWT secret. Set JWT_SECRET before any real deployment.');
const db = new DatabaseSync(path.join(__dirname, 'agritracepay.db'));
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const metrics = [];
const r2 = n => Math.round(n * 100) / 100;
const REQUIRE_FUNDED_BEFORE_PICKUP = true; // true = pickup can start only after the buyer has paid into escrow (set false to allow pickup first)
// Cabuyao's 18 barangays (single source of truth for spelling)
const BARANGAYS = ['Baclaran', 'Banay-banay', 'Banlic', 'Barangay I (Poblacion)', 'Barangay II (Poblacion)', 'Barangay III (Poblacion)', 'Bigaa', 'Butong', 'Casile', 'Diezmo', 'Gulod', 'Mamatid', 'Marinig', 'Niugan', 'Pittland', 'Pulo', 'Sala', 'San Isidro'];
const brgyKey = x => String(x || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const brgyOf = x => BARANGAYS.find(b => brgyKey(b) === brgyKey(x));
// Philippine mobile numbers -> canonical +639XXXXXXXXX (accepts 0917 123 4567, 639171234567, +63 917 123 4567)
const normMobile = s => { const d = String(s || '').replace(/\D/g, ''); const m = d.startsWith('63') ? d.slice(2) : d.startsWith('0') ? d.slice(1) : d; return /^9\d{9}$/.test(m) ? '+63' + m : null; };
const one = (sql, ...a) => { const r = db.prepare(sql).get(...a); return r ? Object.values(r)[0] : undefined; };
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, role TEXT, name TEXT, org TEXT, login TEXT UNIQUE, hash TEXT);
CREATE TABLE IF NOT EXISTS producers(id INTEGER PRIMARY KEY, name TEXT, type TEXT, barangay TEXT, mobile TEXT UNIQUE, pin_hash TEXT);
CREATE TABLE IF NOT EXISTS batches(id INTEGER PRIMARY KEY, code TEXT UNIQUE, producer_id INT, buyer_id INT, product TEXT, kg REAL,
  barangay TEXT, harvest TEXT, rate REAL, notes TEXT, status TEXT DEFAULT 'registered', updated TEXT);
CREATE TABLE IF NOT EXISTS checkpoints(id INTEGER PRIMARY KEY, batch_id INT, stage TEXT, location TEXT, notes TEXT, by_name TEXT, at TEXT, prev TEXT, hash TEXT);
CREATE TABLE IF NOT EXISTS escrow(batch_id INT PRIMARY KEY, amount REAL, status TEXT, release_tx TEXT, released_at TEXT, funded_at TEXT, funded_tx TEXT, payout_at TEXT, payout_tx TEXT);
CREATE TABLE IF NOT EXISTS wallet_tx(id INTEGER PRIMARY KEY, owner TEXT, amount REAL, kind TEXT, batch_code TEXT, note TEXT, tx TEXT, at TEXT, method TEXT);
CREATE TABLE IF NOT EXISTS photos(batch_id INT, kind TEXT, file TEXT, sha TEXT, by_name TEXT, at TEXT, PRIMARY KEY(batch_id, kind));
CREATE TABLE IF NOT EXISTS assist(id INTEGER PRIMARY KEY, batch_id INT, producer_id INT, note TEXT, at TEXT);`);
// Databases made by earlier versions: add the payment columns (nothing is erased)
{ const have = db.prepare('PRAGMA table_info(escrow)').all().map(c => c.name);
  for (const c of ['funded_at', 'funded_tx', 'payout_at', 'payout_tx']) if (!have.includes(c)) db.exec(`ALTER TABLE escrow ADD COLUMN ${c} TEXT`); }
// Payment method column for wallet top-ups (older databases get it added; nothing is erased)
{ const have = db.prepare('PRAGMA table_info(wallet_tx)').all().map(c => c.name);
  if (!have.includes('method')) db.exec('ALTER TABLE wallet_tx ADD COLUMN method TEXT'); }
// Tidy-ups for data entered by earlier versions: canonical mobile format and barangay spelling
for (const p of db.prepare('SELECT id,mobile FROM producers WHERE mobile IS NOT NULL').all()) {
  const m = normMobile(p.mobile); if (m && m !== p.mobile) try { db.prepare('UPDATE producers SET mobile=? WHERE id=?').run(m, p.id); } catch { }
}
for (const t of ['batches', 'producers']) for (const r of db.prepare(`SELECT DISTINCT barangay FROM ${t}`).all()) {
  const c = brgyOf(r.barangay); if (c && c !== r.barangay) db.prepare(`UPDATE ${t} SET barangay=? WHERE barangay=?`).run(c, r.barangay);
}

// ---- Mock mPHP wallets: one ledger table, balance = sum of a wallet's rows. Owners: 'buyer:<id>', 'coop', 'producer:<id>'
const mockTx = (...p) => '0x' + sha(p.join('|') + Date.now() + Math.random()).slice(0, 40);
const addTx = (owner, amount, kind, code, note, at = new Date().toISOString(), tx = null, method = null) =>
  db.prepare('INSERT INTO wallet_tx(owner,amount,kind,batch_code,note,tx,at,method) VALUES(?,?,?,?,?,?,?,?)').run(owner, r2(amount), kind, code || null, note || '', tx, at, method);
const bal = owner => r2(one('SELECT COALESCE(SUM(amount),0) FROM wallet_tx WHERE owner=?', owner));
const ownerOf = u => u.role === 'buyer' ? 'buyer:' + u.id : u.role === 'farmer' ? 'producer:' + u.id : 'coop';
const atomic = fn => { db.exec('BEGIN'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };

function addCheckpoint(b, stage, location, notes, by, at = new Date().toISOString()) {
  const t0 = process.hrtime.bigint();
  const prev = one('SELECT hash FROM checkpoints ORDER BY id DESC LIMIT 1') || '0'.repeat(64);
  const hash = sha(prev + b.code + stage + location + at + by);
  db.prepare('INSERT INTO checkpoints(batch_id,stage,location,notes,by_name,at,prev,hash) VALUES(?,?,?,?,?,?,?,?)')
    .run(b.id, stage, location, notes || '', by, at, prev, hash);
  db.prepare('UPDATE batches SET updated=? WHERE id=?').run(at, b.id);
  metrics.push(Number(process.hrtime.bigint() - t0) / 1e6);
  return hash;
}
function createBatch(o) {
  const id = (one('SELECT MAX(id) FROM batches') || 0) + 1, code = 'AT-' + (1000 + id), at = o.at || new Date().toISOString();
  db.prepare('INSERT INTO batches(id,code,producer_id,buyer_id,product,kg,barangay,harvest,rate,notes,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, code, o.producer_id, o.buyer_id, o.product, o.kg, o.barangay, o.harvest, o.rate, o.notes || '', at);
  db.prepare('INSERT INTO escrow(batch_id,amount,status) VALUES(?,?,?)').run(id, r2(o.kg * o.rate), 'unfunded');
  const b = { id, code };
  addCheckpoint(b, 'Registration', o.barangay + ' landing', 'Batch QR issued by ' + o.by, o.by, at);
  return b;
}
function seed() {
  if (one('SELECT COUNT(*) FROM users')) return;
  const U = (role, name, org, login, pw) => db.prepare('INSERT INTO users(role,name,org,login,hash) VALUES(?,?,?,?,?)').run(role, name, org, login, bcrypt.hashSync(pw, 8)).lastInsertRowid;
  U('officer', 'Mila Cruz', 'Cabuyao Cooperative', 'officer@demo.agritracepay.test', 'officer123');
  U('handler', 'T. Ramos', 'Cabuyao Transport Cooperative', 'HANDLER-DEMO-001', 'handler123');
  const b1 = U('buyer', 'A. Reyes', 'Laguna Public Market', 'buyer@demo.agritracepay.test', 'buyer123');
  const b2 = U('buyer', 'Ka Inato', 'Ka Inato Restaurant - Cabuyao', 'kainato@demo.agritracepay.test', 'buyer123');
  const b3 = U('buyer', 'Luzviminda', 'Luzviminda Snack Store', 'luz@demo.agritracepay.test', 'buyer123');
  const b4 = U('buyer', 'Stall 14', 'Laguna Market Stall #14', 'stall14@demo.agritracepay.test', 'buyer123');
  const P = (n, t, br, m) => db.prepare('INSERT INTO producers(name,type,barangay,mobile,pin_hash) VALUES(?,?,?,?,?)').run(n, t, br, m, bcrypt.hashSync('123456', 8)).lastInsertRowid;
  const p1 = P('Juan de la Cruz', 'Fisherfolk', 'Banay-banay', '+639123456781'), p2 = P('Elena Bautista', 'Farmer', 'San Isidro', '+639123456789'),
    p3 = P('Pedro Mercado', 'Fisherfolk', 'Niugan', '+639123456783'), p4 = P('Ricardo Sarmiento', 'Farmer', 'Gulod', '+639123456784');
  const mk = (p, b, product, kg, br, rate, at) => createBatch({ producer_id: p, buyer_id: b, product, kg, barangay: br, rate, harvest: at.slice(0, 10), by: 'Mila Cruz', at });
  const tx = (b, st, loc, by, at, status, es) => { addCheckpoint(b, st, loc, '', by, at); db.prepare('UPDATE batches SET status=? WHERE id=?').run(status, b.id); if (es) db.prepare('UPDATE escrow SET status=? WHERE batch_id=?').run(es, b.id); };
  let b = mk(p1, b1, 'Fresh Tilapia', 25, 'Banay-banay', 75, '2026-11-24T06:10:00+08:00');
  tx(b, 'Weighing / packing', 'Cooperative station', 'Mila Cruz', '2026-11-24T08:45:00+08:00', 'in_transit', 'held');
  tx(b, 'Transport scan', 'City transport terminal', 'T. Ramos', '2026-11-25T14:32:00+08:00', 'in_transit');
  tx(b, 'Cold storage', 'Cabuyao cold storage', 'T. Ramos', '2026-11-26T19:42:00+08:00', 'in_transit');
  b = mk(p2, b2, 'Kangkong bundles', 18, 'San Isidro', 30, '2026-11-24T07:20:00+08:00');
  tx(b, 'Weighing / packing', 'Cooperative station', 'Mila Cruz', '2026-11-25T06:05:00+08:00', 'in_transit', 'held');
  tx(b, 'Transport scan', 'City transport terminal', 'T. Ramos', '2026-11-25T09:40:00+08:00', 'in_transit');
  b = mk(p3, b3, 'Dried fish (tinapa)', 12, 'Niugan', 35, '2026-11-20T08:00:00+08:00');
  tx(b, 'Transport scan', 'City transport terminal', 'T. Ramos', '2026-11-21T09:00:00+08:00', 'in_transit', 'held');
  const h = addCheckpoint(b, 'Receipt confirmed', 'Luzviminda Snack Store', '', 'Luzviminda', '2026-11-22T10:04:00+08:00');
  db.prepare("UPDATE batches SET status='released' WHERE id=?").run(b.id);
  db.prepare("UPDATE escrow SET status='released',release_tx=?,released_at=? WHERE batch_id=?").run('0x' + h.slice(0, 40), '2026-11-22T10:04:00+08:00', b.id);
  mk(p4, b4, 'Okra', 12, 'Gulod', 30, '2026-11-28T08:05:00+08:00');
}
// Extra demo accounts (idempotent: only runs once, also on databases created by older versions)
function seedExtra() {
  if (one("SELECT COUNT(*) FROM producers WHERE mobile='+639171234501'")) return;
  const addBuyer = (name, org, login) => db.prepare("INSERT OR IGNORE INTO users(role,name,org,login,hash) VALUES('buyer',?,?,?,?)").run(name, org, login, bcrypt.hashSync('buyer123', 8));
  addBuyer('Rosa Villareal', 'Cabuyao Fresh Mart', 'rosa@demo.agritracepay.test');
  addBuyer('Chef Dado', "Dado's Carinderia", 'dado@demo.agritracepay.test');
  addBuyer('Mang Tonyo', "Tonyo's Fish Stand", 'tonyo@demo.agritracepay.test');
  addBuyer('Nena Lim', 'Sala Grocery & Sari-sari Store', 'nena@demo.agritracepay.test');
  const addProd = (name, type, br, m) => db.prepare('INSERT OR IGNORE INTO producers(name,type,barangay,mobile,pin_hash) VALUES(?,?,?,?,?)').run(name, type, br, m, bcrypt.hashSync('123456', 8));
  [['Maria Santos', 'Farmer', 'Marinig', '+639171234501'], ['Roberto Dela Peña', 'Fisherfolk', 'Bigaa', '+639171234502'], ['Lorna Aquino', 'Farmer', 'Casile', '+639171234503'],
    ['Danilo Villanueva', 'Fisherfolk', 'Banlic', '+639171234504'], ['Teresita Manalo', 'Farmer', 'Pulo', '+639171234505'], ['Alfredo Navarro', 'Fisherfolk', 'Baclaran', '+639171234506'],
    ['Corazon Pascual', 'Farmer', 'Sala', '+639171234507'], ['Eduardo Macaraeg', 'Fisherfolk', 'Butong', '+639171234508']].forEach(a => addProd(...a));
  const bid = l => one('SELECT id FROM users WHERE login=?', l), pid = m => one('SELECT id FROM producers WHERE mobile=?', m), ago = h => new Date(Date.now() - h * 36e5).toISOString();
  const mk = (m, buyer, product, kg, br, rate, h) => createBatch({ producer_id: pid(m), buyer_id: bid(buyer), product, kg, barangay: br, rate, harvest: ago(h).slice(0, 10), by: 'Mila Cruz', at: ago(h) });
  const step = (b, st, loc, by, h) => { addCheckpoint(b, st, loc, '', by, ago(h)); db.prepare("UPDATE batches SET status='in_transit' WHERE id=?").run(b.id); db.prepare("UPDATE escrow SET status='held' WHERE batch_id=?").run(b.id); };
  mk('+639171234501', 'rosa@demo.agritracepay.test', 'Eggplant (talong)', 20, 'Marinig', 45, 3);
  let b = mk('+639171234502', 'tonyo@demo.agritracepay.test', 'Fresh Bangus', 30, 'Bigaa', 120, 30);
  step(b, 'Weighing / packing', 'Cooperative station', 'Mila Cruz', 28); step(b, 'Transport scan', 'City transport terminal', 'T. Ramos', 20);
  b = mk('+639171234503', 'dado@demo.agritracepay.test', 'Sitaw (string beans)', 15, 'Casile', 55, 22);
  step(b, 'Transport scan', 'City transport terminal', 'T. Ramos', 12);
  b = mk('+639171234504', 'nena@demo.agritracepay.test', 'Tilapia', 40, 'Banlic', 80, 70);
  step(b, 'Transport scan', 'City transport terminal', 'T. Ramos', 60); step(b, 'Cold storage', 'Cabuyao cold storage', 'T. Ramos', 50);
  const h = addCheckpoint(b, 'Receipt confirmed', 'Sala Grocery & Sari-sari Store', 'Buyer confirmed delivery', 'Nena Lim', ago(40));
  db.prepare("UPDATE batches SET status='released' WHERE id=?").run(b.id);
  db.prepare("UPDATE escrow SET status='released',release_tx=?,released_at=? WHERE batch_id=?").run('0x' + h.slice(0, 40), ago(40), b.id);
  mk('+639171234505', 'rosa@demo.agritracepay.test', 'Kamote (sweet potato)', 25, 'Pulo', 28, 5);
}
seed(); seedExtra();
// Brings demo data and older databases in line with the payment flow (safe to run on every start):
// batches already in transit/released count as paid (opening test credit), released money reaches the cooperative wallet,
// and old "awaiting pickup" batches that nobody paid for become "unfunded".
function syncWallets() {
  atomic(() => {
    for (const e of db.prepare('SELECT e.*,b.code,b.buyer_id FROM escrow e JOIN batches b ON b.id=e.batch_id').all()) {
      if (!e.funded_at) {
        if (e.status === 'awaiting_pickup') { db.prepare("UPDATE escrow SET status='unfunded' WHERE batch_id=?").run(e.batch_id); continue; }
        if (e.status === 'held' || e.status === 'released') {
          const at = one('SELECT at FROM checkpoints WHERE batch_id=? ORDER BY id LIMIT 1', e.batch_id) || new Date().toISOString(), ow = 'buyer:' + e.buyer_id, h = mockTx(e.code, 'fund');
          addTx(ow, e.amount, 'topup', e.code, 'Opening test credit', at, mockTx(e.code, 'topup'));
          addTx(ow, -e.amount, 'fund', e.code, 'Payment held in escrow', at, h);
          db.prepare('UPDATE escrow SET funded_at=?,funded_tx=? WHERE batch_id=?').run(at, h, e.batch_id);
        }
      }
      if (e.status === 'released' && !one("SELECT COUNT(*) FROM wallet_tx WHERE owner='coop' AND kind='release' AND batch_code=?", e.code))
        addTx('coop', e.amount, 'release', e.code, 'Delivery confirmed by buyer', e.released_at || new Date().toISOString(), e.release_tx);
    }
  });
}
syncWallets();

const app = express();
// CORS: lets the frontend open from a different address/port than the backend (Authorization header, no cookies).
// Set CORS_ORIGIN=http://localhost:5500 (comma-separated for several) to restrict it; default allows any origin for development.
const ORIGINS = (process.env.CORS_ORIGIN || '*').split(',').map(o => o.trim()).filter(Boolean);
app.use((req, res, next) => {
  const o = req.headers.origin;
  if (o && (ORIGINS.includes('*') || ORIGINS.includes(o))) { res.setHeader('Access-Control-Allow-Origin', ORIGINS.includes('*') ? '*' : o); res.setHeader('Vary', 'Origin'); }
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization'); res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'same-origin'); if (req.path.startsWith('/api')) res.setHeader('Cache-Control', 'no-store'); next(); });
const smallJson = express.json({ limit: '50kb' });
app.use((req, res, next) => /^\/api\/batches\/[^/]+\/photo\//.test(req.path) ? next() : smallJson(req, res, next)); if (process.env.SERVE_FRONTEND !== 'false') app.use(express.static(path.join(__dirname, '..', 'frontend'))); // set SERVE_FRONTEND=false to run API only
const auth = (...roles) => (req, res, next) => {
  try { req.u = jwt.verify((req.headers.authorization || '').slice(7), SECRET); } catch { return res.status(401).json({ error: 'Please sign in again.' }); }
  if (roles.length && !roles.includes(req.u.role)) return res.status(403).json({ error: 'Your role cannot do this.' });
  next();
};
const Q = `SELECT b.*,p.name producer,p.type ptype,u.name buyer,u.org buyer_org,e.amount,e.status estatus,e.release_tx,e.released_at,e.funded_at,e.payout_at,e.payout_tx
 FROM batches b JOIN producers p ON p.id=b.producer_id JOIN users u ON u.id=b.buyer_id LEFT JOIN escrow e ON e.batch_id=b.id`;
const scope = u => u.role === 'buyer' ? [' WHERE b.buyer_id=?', [u.id]] : u.role === 'farmer' ? [' WHERE b.producer_id=?', [u.id]] : ['', []];
const bad = (res, m, c = 400) => res.status(c).json({ error: m });

const attempts = new Map(); // simple brute-force guard: 10 failed sign-ins / 15 min per device + account
const recent = k => { const n = Date.now(), a = (attempts.get(k) || []).filter(t => n - t < 9e5); attempts.set(k, a); return a; };
app.post('/api/login', (req, res) => {
  const { role, login, secret } = req.body || {}; let u;
  if (typeof login !== 'string' || typeof secret !== 'string' || !login.trim() || !secret) return bad(res, 'Please fill in all fields.');
  if (!['officer', 'handler', 'buyer', 'farmer'].includes(role)) return bad(res, 'Please choose a role.');
  const key = (req.ip || '') + '|' + role + '|' + login.trim().toLowerCase();
  if (recent(key).length >= 10) return bad(res, 'Too many attempts. Please wait a few minutes and try again.', 429);
  if (role === 'farmer') {
    const m = normMobile(login), p = db.prepare('SELECT * FROM producers WHERE mobile IN (?,?)').get(m || login.trim(), m ? '0' + m.slice(3) : login.trim());
    if (p && p.pin_hash && bcrypt.compareSync(secret, p.pin_hash)) u = { role, id: p.id, name: p.name, org: p.type };
  } else {
    const r = db.prepare('SELECT * FROM users WHERE lower(login)=lower(?) AND role=?').get(login.trim(), role);
    if (r && bcrypt.compareSync(secret, r.hash)) u = { role, id: r.id, name: r.name, org: r.org };
  }
  if (!u) { recent(key).push(Date.now()); return bad(res, 'Incorrect credentials for this role.', 401); }
  attempts.delete(key);
  res.json({ token: jwt.sign(u, SECRET, { expiresIn: '8h' }), user: u });
});
// Self sign-up: buyers and farmers/fisherfolk only. Officer and handler accounts are issued by the cooperative.
app.post('/api/signup', (req, res) => {
  const d = req.body || {}, role = d.role, key = (req.ip || '') + '|signup';
  if (recent(key).length >= 10) return bad(res, 'Too many sign-up attempts. Please wait a few minutes and try again.', 429);
  recent(key).push(Date.now());
  const name = String(d.name || '').trim().replace(/\s+/g, ' ');
  if (!['buyer', 'farmer'].includes(role)) return bad(res, 'Sign-up is only open to buyers and farmers. Officer and handler accounts are created by the cooperative.');
  if (name.length < 2 || name.length > 80) return bad(res, 'Enter your full name.');
  let u;
  if (role === 'buyer') {
    const org = String(d.org || '').trim().replace(/\s+/g, ' '), email = String(d.login || '').trim().toLowerCase(), pw = String(d.secret || '');
    if (org.length < 2 || org.length > 80) return bad(res, 'Enter your business or store name.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 120) return bad(res, 'Enter a valid email address.');
    if (pw.length < 8 || pw.length > 72) return bad(res, 'Password must be 8 to 72 characters.');
    if (db.prepare('SELECT 1 FROM users WHERE lower(login)=lower(?)').get(email)) return bad(res, 'That email already has an account. Sign in instead.', 409);
    const id = db.prepare("INSERT INTO users(role,name,org,login,hash) VALUES('buyer',?,?,?,?)").run(name, org, email, bcrypt.hashSync(pw, 8)).lastInsertRowid;
    u = { role, id: Number(id), name, org };
  } else {
    const type = d.ptype, brgy = brgyOf(d.barangay), mobile = normMobile(d.login), pin = String(d.secret || '');
    if (!['Farmer', 'Fisherfolk'].includes(type)) return bad(res, 'Choose Farmer or Fisherfolk.');
    if (!brgy) return bad(res, 'Choose your barangay.');
    if (!mobile) return bad(res, 'Enter a valid mobile number, e.g. 0917 123 4567.');
    if (!/^\d{6}$/.test(pin)) return bad(res, 'PIN must be exactly 6 digits.');
    if (db.prepare('SELECT 1 FROM producers WHERE mobile IN (?,?)').get(mobile, '0' + mobile.slice(3))) return bad(res, 'That mobile number already has an account. Sign in instead.', 409);
    if (db.prepare('SELECT 1 FROM producers WHERE lower(name)=lower(?) AND barangay=?').get(name, brgy)) return bad(res, 'A member with this name is already registered in that barangay. If that is you, ask your cooperative officer to add your mobile number and PIN.', 409);
    let id; try { id = db.prepare('INSERT INTO producers(name,type,barangay,mobile,pin_hash) VALUES(?,?,?,?,?)').run(name, type, brgy, mobile, bcrypt.hashSync(pin, 8)).lastInsertRowid; }
    catch { return bad(res, 'That mobile number already has an account. Sign in instead.', 409); }
    u = { role, id: Number(id), name, org: type };
  }
  res.json({ token: jwt.sign(u, SECRET, { expiresIn: '8h' }), user: u });
});
app.get('/api/batches', auth(), (req, res) => { const [w, a] = scope(req.u); res.json(db.prepare(Q + w + ' ORDER BY b.id DESC').all(...a)); });
app.get('/api/batches/:code', auth(), (req, res) => {
  const [w, a] = scope(req.u), b = db.prepare(Q + (w ? w + ' AND' : ' WHERE') + ' b.code=?').get(...a, req.params.code.toUpperCase());
  if (!b) return bad(res, 'Batch not found or not assigned to you.', 404);
  b.checkpoints = db.prepare('SELECT stage,location,notes,by_name,at,hash FROM checkpoints WHERE batch_id=? ORDER BY id').all(b.id);
  b.photos = {}; for (const p of db.prepare('SELECT kind,by_name,at FROM photos WHERE batch_id=?').all(b.id)) b.photos[p.kind] = { by: p.by_name, at: p.at };
  res.json(b);
});
app.get('/api/batches/:code/qr', auth(), async (req, res, next) => {
  try {
    const code = req.params.code.toUpperCase(), [w, a] = scope(req.u);
    if (!db.prepare('SELECT 1 FROM batches b' + (w ? w + ' AND' : ' WHERE') + ' b.code=?').get(...a, code)) return bad(res, 'Batch not found or not assigned to you.', 404);
    res.json({ qr: await QR.toDataURL(code, { margin: 1, width: 300 }) });
  } catch (e) { next(e); }
});

// ---- Photos: the cooperative officer adds the product photo (before pickup); the buyer adds a receipt photo while confirming delivery.
// Stored as files in /uploads. Only the batch's own buyer, farmer, handlers and officers can view them.
app.post('/api/batches/:code/photo/:kind', auth('officer', 'buyer'), express.json({ limit: '2mb' }), (req, res) => {
  const kind = req.params.kind, code = req.params.code.toUpperCase();
  if (!((req.u.role === 'officer' && kind === 'product') || (req.u.role === 'buyer' && kind === 'receipt'))) return bad(res, 'Your role cannot add this photo.', 403);
  const b = req.u.role === 'buyer' ? db.prepare('SELECT * FROM batches WHERE code=? AND buyer_id=?').get(code, req.u.id) : db.prepare('SELECT * FROM batches WHERE code=?').get(code);
  if (!b) return bad(res, 'Batch not found or not assigned to you.', 404);
  if (kind === 'product' && b.status !== 'registered') return bad(res, 'The product photo can only be changed before pickup.');
  if (kind === 'receipt' && b.status !== 'in_transit') return bad(res, 'The receipt photo is added while confirming delivery.');
  const m = /^data:image\/(?:jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String((req.body || {}).image || ''));
  if (!m) return bad(res, 'Choose a JPEG, PNG or WebP image.');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 200 || buf.length > 1.2e6) return bad(res, 'The photo is too large. Try a smaller picture.');
  const head4 = buf.subarray(0, 4).toString('hex'),
    ext = head4.startsWith('ffd8ff') ? 'jpg' : head4 === '89504e47' ? 'png' : (buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP') ? 'webp' : null;
  if (!ext) return bad(res, 'That file is not a valid image.');
  const file = crypto.randomBytes(16).toString('hex') + '.' + ext, old = db.prepare('SELECT file FROM photos WHERE batch_id=? AND kind=?').get(b.id, kind);
  fs.writeFileSync(path.join(UP, file), buf);
  db.prepare('INSERT OR REPLACE INTO photos(batch_id,kind,file,sha,by_name,at) VALUES(?,?,?,?,?,?)').run(b.id, kind, file, sha(m[1]), req.u.name, new Date().toISOString());
  if (old) fs.unlink(path.join(UP, old.file), () => { });
  res.json({ ok: true });
});
app.get('/api/batches/:code/photo/:kind', auth(), (req, res) => {
  const [w, a] = scope(req.u), b = db.prepare('SELECT b.id FROM batches b' + (w ? w + ' AND' : ' WHERE') + ' b.code=?').get(...a, req.params.code.toUpperCase());
  if (!b) return bad(res, 'Batch not found or not assigned to you.', 404);
  const p = db.prepare('SELECT file FROM photos WHERE batch_id=? AND kind=?').get(b.id, req.params.kind);
  if (!p) return bad(res, 'No photo.', 404);
  res.set('Cache-Control', 'private, no-store'); res.sendFile(path.join(UP, p.file));
});
app.get('/api/buyers', auth('officer'), (req, res) => res.json(db.prepare("SELECT id,name,org FROM users WHERE role='buyer'").all()));
app.get('/api/producers', auth('officer'), (req, res) => res.json(db.prepare('SELECT id,name,type,barangay FROM producers').all()));
app.get('/api/officer', auth('farmer'), (req, res) => res.json(db.prepare("SELECT name FROM users WHERE role='officer'").get()));
app.get('/api/activity', auth('officer'), (req, res) => res.json(db.prepare(
  'SELECT c.stage,c.location,c.by_name,c.at,b.code,b.product FROM checkpoints c JOIN batches b ON b.id=c.batch_id ORDER BY c.id DESC LIMIT 6').all()));

app.post('/api/batches', auth('officer'), (req, res) => {
  const d = req.body || {}, kg = +d.kg, rate = +d.rate, product = String(d.product || '').trim();
  if (!product || !d.harvest || !d.buyer_id) return bad(res, 'Please complete all required fields.');
  if (product.length > 80 || String(d.notes || '').length > 300) return bad(res, 'Product name or notes are too long.');
  if (!(kg > 0 && kg <= 100000) || !(rate > 0 && rate <= 100000)) return bad(res, 'Quantity and rate must be greater than zero and realistic.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.harvest) || isNaN(Date.parse(d.harvest))) return bad(res, 'Enter a valid harvest date.');
  if (d.harvest > new Date(Date.now() + 864e5).toISOString().slice(0, 10)) return bad(res, 'Harvest date cannot be in the future.');
  const brgy = brgyOf(d.barangay); if (!brgy) return bad(res, 'Choose a Cabuyao barangay from the list.');
  if (!db.prepare("SELECT 1 FROM users WHERE id=? AND role='buyer'").get(+d.buyer_id)) return bad(res, 'Choose a valid buyer.');
  let p;
  if (d.producer_id) { p = db.prepare('SELECT * FROM producers WHERE id=?').get(+d.producer_id); if (!p) return bad(res, 'Member not found.'); }
  else {
    const name = String(d.producer || '').trim(), mobile = d.mobile ? normMobile(d.mobile) : null;
    if (!name || name.length > 80) return bad(res, 'Enter the producer name.');
    if (!['Farmer', 'Fisherfolk'].includes(d.ptype)) return bad(res, 'Choose Farmer or Fisherfolk.');
    if (d.mobile && !mobile) return bad(res, 'Enter a valid mobile number, e.g. 0917 123 4567.');
    if (d.pin && !/^\d{6}$/.test(d.pin)) return bad(res, 'Member PIN must be 6 digits.');
    if (!!mobile !== !!d.pin) return bad(res, 'Mobile number and PIN go together: fill in both so the member can sign in, or leave both empty.');
    if (db.prepare('SELECT 1 FROM producers WHERE lower(name)=lower(?) AND barangay=?').get(name, brgy)) return bad(res, 'This member is already registered. Pick them from the "Existing member" list.');
    try { p = { id: db.prepare('INSERT INTO producers(name,type,barangay,mobile,pin_hash) VALUES(?,?,?,?,?)').run(name, d.ptype, brgy, mobile, d.pin ? bcrypt.hashSync(d.pin, 8) : null).lastInsertRowid }; }
    catch { return bad(res, 'That mobile number is already registered.'); }
  }
  const b = createBatch({ producer_id: p.id, buyer_id: +d.buyer_id, product, kg, barangay: brgy, harvest: d.harvest, rate, notes: String(d.notes || '').trim(), by: req.u.name });
  res.json({ code: b.code });
});
const STAGES = ['Weighing / packing', 'Transport scan', 'Cold storage', 'Buyer receiving'];
app.post('/api/batches/:code/checkpoints', auth('handler', 'officer'), (req, res) => {
  const b = db.prepare('SELECT * FROM batches WHERE code=?').get(req.params.code.toUpperCase()), d = req.body || {};
  if (!b) return bad(res, 'Batch not found.', 404);
  if (b.status === 'released') return bad(res, 'This batch is already delivered and closed.');
  if (REQUIRE_FUNDED_BEFORE_PICKUP && !one('SELECT funded_at FROM escrow WHERE batch_id=?', b.id)) return bad(res, 'The buyer has not paid into escrow yet. Pickup can start once the payment is held.');
  if (!STAGES.includes(d.stage) || !d.location?.trim()) return bad(res, 'Choose a stage and enter the checkpoint location.');
  if (d.location.length > 100) return bad(res, 'Location is too long.');
  const loc = d.location.trim(), last = db.prepare('SELECT stage,location,at FROM checkpoints WHERE batch_id=? ORDER BY id DESC LIMIT 1').get(b.id);
  if (last && last.stage === d.stage && last.location.toLowerCase() === loc.toLowerCase() && Date.now() - Date.parse(last.at) < 6e4) return bad(res, 'This checkpoint was just recorded.');
  addCheckpoint(b, d.stage, loc, String(d.notes || '').slice(0, 300), req.u.name);
  db.prepare("UPDATE batches SET status='in_transit' WHERE id=?").run(b.id);
  db.prepare("UPDATE escrow SET status='held' WHERE batch_id=? AND status='awaiting_pickup'").run(b.id);
  res.json({ ok: true });
});
app.post('/api/batches/:code/confirm', auth('buyer'), (req, res) => {
  const b = db.prepare('SELECT * FROM batches WHERE code=? AND buyer_id=?').get(req.params.code.toUpperCase(), req.u.id);
  if (!b) return bad(res, 'Batch not assigned to you.', 404);
  if (b.status !== 'in_transit') return bad(res, 'Only in-transit batches can be confirmed.');
  const es = db.prepare('SELECT amount,funded_at FROM escrow WHERE batch_id=?').get(b.id);
  if (!es || !es.funded_at) return bad(res, 'This batch has not been paid into escrow yet. Pay first, then confirm receipt.');
  const at = new Date().toISOString(); let tx;
  atomic(() => {
    const h = addCheckpoint(b, 'Receipt confirmed', req.u.org, 'Buyer confirmed delivery', req.u.name, at); tx = '0x' + h.slice(0, 40);
    db.prepare("UPDATE batches SET status='released' WHERE id=?").run(b.id);
    db.prepare("UPDATE escrow SET status='released',release_tx=?,released_at=? WHERE batch_id=?").run(tx, at, b.id);
    addTx('coop', es.amount, 'release', b.code, 'Delivery confirmed by ' + req.u.name, at, tx);
  });
  res.json({ tx });
});
// ---- Payments (mock mPHP): buyer tops up -> pays into escrow -> confirms delivery (release to cooperative) -> officer pays the farmer
app.get('/api/wallet', auth('buyer', 'farmer', 'officer'), (req, res) => {
  const ow = ownerOf(req.u);
  res.json({ balance: bal(ow), tx: db.prepare('SELECT amount,kind,batch_code,note,tx,at,method FROM wallet_tx WHERE owner=? ORDER BY id DESC LIMIT 30').all(ow) });
});
// Mock payment methods (labels only: no real GCash/Maya/bank connection, no real money)
const PAY_METHODS = { gcash: 'GCash', maya: 'Maya', bank: 'Bank transfer', cash: 'Cash at cooperative office' };
app.post('/api/wallet/topup', auth('buyer'), (req, res) => {
  const amt = r2(+(req.body || {}).amount);
  if (!(amt >= 1 && amt <= 1000000)) return bad(res, 'Enter an amount from 1 to 1,000,000 mPHP.');
  const m = PAY_METHODS[(req.body || {}).method];
  if (!m) return bad(res, 'Choose a payment method.');
  const ref = mockTx(req.u.id, 'topup');
  addTx(ownerOf(req.u), amt, 'topup', null, 'Test top-up via ' + m, new Date().toISOString(), ref, (req.body || {}).method);
  res.json({ balance: bal(ownerOf(req.u)), method: m, ref });
});
app.post('/api/batches/:code/fund', auth('buyer'), (req, res) => {
  const b = db.prepare('SELECT * FROM batches WHERE code=? AND buyer_id=?').get(req.params.code.toUpperCase(), req.u.id);
  if (!b) return bad(res, 'Batch not assigned to you.', 404);
  const e = db.prepare('SELECT * FROM escrow WHERE batch_id=?').get(b.id);
  if (!e) return bad(res, 'No payment is set for this batch.');
  if (e.funded_at) return bad(res, 'This batch is already paid.');
  const ow = ownerOf(req.u);
  if (bal(ow) < e.amount) return bad(res, 'Not enough mPHP in your wallet. Top up first.');
  const at = new Date().toISOString(), h = mockTx(b.code, 'fund');
  atomic(() => {
    addTx(ow, -e.amount, 'fund', b.code, 'Payment held in escrow', at, h);
    db.prepare('UPDATE escrow SET status=?,funded_at=?,funded_tx=? WHERE batch_id=?').run(b.status === 'in_transit' ? 'held' : 'awaiting_pickup', at, h, b.id);
  });
  res.json({ tx: h });
});
app.post('/api/batches/:code/payout', auth('officer'), (req, res) => {
  const b = db.prepare('SELECT b.*,p.name pname FROM batches b JOIN producers p ON p.id=b.producer_id WHERE b.code=?').get(req.params.code.toUpperCase());
  if (!b) return bad(res, 'Batch not found.', 404);
  const e = db.prepare('SELECT * FROM escrow WHERE batch_id=?').get(b.id);
  if (!e || e.status !== 'released') return bad(res, 'The payout can be sent only after the buyer confirms delivery.');
  if (e.payout_at) return bad(res, 'This payout was already sent.');
  if (bal('coop') < e.amount) return bad(res, 'The cooperative wallet balance is too low.');
  const at = new Date().toISOString(), h = mockTx(b.code, 'payout');
  atomic(() => {
    addTx('coop', -e.amount, 'payout', b.code, 'Payout to ' + b.pname, at, h);
    addTx('producer:' + b.producer_id, e.amount, 'payout_in', b.code, 'Payment from the cooperative', at, h);
    db.prepare('UPDATE escrow SET payout_at=?,payout_tx=? WHERE batch_id=?').run(at, h, b.id);
  });
  res.json({ tx: h });
});
app.post('/api/assist', auth('farmer'), (req, res) => {
  const b = db.prepare('SELECT id FROM batches WHERE code=? AND producer_id=?').get(String((req.body || {}).code || '').toUpperCase(), req.u.id);
  if (!b) return bad(res, 'Batch not found.', 404);
  const at = new Date().toISOString();
  if (db.prepare('SELECT 1 FROM assist WHERE batch_id=? AND at>?').get(b.id, new Date(Date.now() - 3e5).toISOString())) return res.json({ ok: true, duplicate: true });
  db.prepare('INSERT INTO assist(batch_id,producer_id,note,at) VALUES(?,?,?,?)').run(b.id, req.u.id, 'Check-in request', at); res.json({ ok: true });
});
app.get('/api/assist', auth('officer'), (req, res) => res.json(db.prepare(
  'SELECT a.at,b.code,b.product,p.name producer,p.mobile FROM assist a JOIN batches b ON b.id=a.batch_id JOIN producers p ON p.id=a.producer_id ORDER BY a.id DESC LIMIT 5').all()));
// Recomputes the whole hash chain, so any edited or deleted checkpoint is detected.
app.get('/api/verify', auth('officer'), (req, res) => {
  const rows = db.prepare('SELECT c.*,b.code FROM checkpoints c JOIN batches b ON b.id=c.batch_id ORDER BY c.id').all(); let prev = '0'.repeat(64), broken = null;
  for (const r of rows) { if (r.prev !== prev || r.hash !== sha(prev + r.code + r.stage + r.location + r.at + r.by_name)) { broken = r.id; break; } prev = r.hash; }
  res.json({ records: rows.length, ok: broken === null, broken });
});
app.get('/api/reports', auth('officer'), (req, res) => {
  const n = s => one(s), stages = {};
  ['Registration', 'Weighing / packing', 'Transport scan', 'Cold storage', 'Receipt confirmed'].forEach(s => stages[s] = one('SELECT COUNT(DISTINCT batch_id) FROM checkpoints WHERE stage=?', s));
  const bar = {}; db.prepare('SELECT barangay,COUNT(*) c FROM batches GROUP BY barangay ORDER BY c DESC, barangay').all().forEach(r => bar[r.barangay] = r.c);
  res.json({ batches: n('SELECT COUNT(*) FROM batches'), checkpoints: n('SELECT COUNT(*) FROM checkpoints'), receipts: n("SELECT COUNT(*) FROM batches WHERE status='released'"),
    assists: n('SELECT COUNT(*) FROM assist'), stages, barangays: bar, avgMs: metrics.length ? +(metrics.reduce((a, b) => a + b, 0) / metrics.length).toFixed(2) : null });
});
app.use((req, res, next) => req.path.startsWith('/api') ? bad(res, 'Not found.', 404) : next());
app.use((err, req, res, next) => { console.error(err); bad(res, 'Something went wrong. Please try again.', 500); });
app.listen(process.env.PORT || 3000, () => console.log('AgriTracePay running at http://localhost:' + (process.env.PORT || 3000)));

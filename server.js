import express from 'express';
import crypto from 'node:crypto';
import pg from 'pg';

const { DATABASE_URL, BOT_TOKEN, OPENAI_API_KEY, OPENAI_MODEL, PORT = 3000 } = process.env;
const CATS = ['plumbing','electrical','carpentry','painting','masonry','welding','cleaning','appliance','other'];
const PERIODS = ['day','job','month'];
const db = new pg.Pool({ connectionString: DATABASE_URL });
let dbError = null;
try {
await db.query(`CREATE TABLE IF NOT EXISTS posts(
  id SERIAL PRIMARY KEY, user_id BIGINT, kind TEXT, category TEXT, title TEXT, city TEXT,
  salary INT, period TEXT, phone TEXT, created TIMESTAMPTZ DEFAULT now())`);

await db.query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS name TEXT;
  CREATE TABLE IF NOT EXISTS comments(id SERIAL PRIMARY KEY, post_id INT REFERENCES posts(id) ON DELETE CASCADE,
  user_id BIGINT, name TEXT, username TEXT, body TEXT, applied BOOLEAN, created TIMESTAMPTZ DEFAULT now())`);
await db.query(`CREATE TABLE IF NOT EXISTS messages(id SERIAL PRIMARY KEY, post_id INT REFERENCES posts(id) ON DELETE CASCADE,
  from_id BIGINT, to_id BIGINT, from_name TEXT, body TEXT, seen BOOLEAN DEFAULT false, created TIMESTAMPTZ DEFAULT now())`);
} catch (e) {
  dbError = String(e.message || e.code).replace(/postgres(ql)?:\/\/\S+/g, '[hidden]');
  console.error('Database setup failed:', dbError);
}
const app = express();
app.use(express.json({ limit: '10kb' }));
app.get('/', (_, res) => res.sendFile(new URL('./index.html', import.meta.url).pathname));

// Setup check: shows what is wrong without showing any secret
app.get('/api/health', (_, res) => res.json({
  database: dbError || 'ok', DATABASE_URL: !!DATABASE_URL, BOT_TOKEN: !!BOT_TOKEN }));

// Proves the request really came from a Telegram user
function auth(req, res, next) {
  const p = new URLSearchParams(req.get('x-telegram') || '');
  const hash = p.get('hash'); p.delete('hash');
  const data = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const key = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const good = crypto.createHmac('sha256', key).update(data).digest('hex');
  if (hash !== good || Date.now() / 1000 - p.get('auth_date') > 86400) return res.status(401).json({ error: 'auth' });
  req.user = JSON.parse(p.get('user')); next();
}
const wrap = f => (req, res) => f(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'server' }); });

async function find({ kind, category, city, minSalary, period, q }) {
  const where = [], vals = [];
  const add = (sql, v) => { vals.push(v); where.push(sql.replace('?', '$' + vals.length)); };
  if (q) add('title ILIKE ?', `%${q}%`);
  if (kind) add('kind=?', kind);
  if (CATS.includes(category)) add('category=?', category);
  if (city) add('city ILIKE ?', `%${city}%`);
  if (+minSalary > 0) add('salary>=?', Math.floor(+minSalary));
  if (PERIODS.includes(period)) add('period=?', period);
  const sql = `SELECT posts.*, (SELECT count(*) FROM comments c WHERE c.post_id=posts.id) AS replies FROM posts ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created DESC LIMIT 50`;
  return (await db.query(sql, vals)).rows;
}

app.get('/api/posts', wrap(async (req, res) => res.json(await find(req.query))));

app.post('/api/posts', auth, wrap(async (req, res) => {
  const { kind, category, title, city, salary, period, phone } = req.body;
  const ok = ['job','worker'].includes(kind) && CATS.includes(category) && PERIODS.includes(period)
    && title?.trim() && city?.trim() && +salary > 0 && +salary < 1e7 && /^\+?\d{9,15}$/.test(phone);
  if (!ok) return res.status(400).json({ error: 'invalid' });
  const n = await db.query(`SELECT count(*) FROM posts WHERE user_id=$1 AND created > now() - interval '1 day'`, [req.user.id]);
  if (+n.rows[0].count >= 5) return res.status(429).json({ error: 'limit' });
  await db.query('INSERT INTO posts(user_id,kind,category,title,city,salary,period,phone,name) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [req.user.id, kind, category, title.trim().slice(0, 200), city.trim().slice(0, 50), Math.floor(+salary), period, phone, req.user.first_name]);
  res.json({ ok: true });
}));

app.delete('/api/posts/:id', auth, wrap(async (req, res) => {
  await db.query('DELETE FROM posts WHERE id=$1 AND user_id=$2', [parseInt(req.params.id) || 0, req.user.id]);
  res.json({ ok: true });
}));

app.get('/api/posts/:id/comments', wrap(async (req, res) => res.json(
  (await db.query('SELECT * FROM comments WHERE post_id=$1 ORDER BY id LIMIT 100', [parseInt(req.params.id) || 0])).rows)));

app.post('/api/posts/:id/comments', auth, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0, u = req.user, applied = !!req.body.applied;
  const body = String(req.body.body || '').trim().slice(0, 300);
  const post = (await db.query('SELECT user_id, title FROM posts WHERE id=$1', [id])).rows[0];
  if (!post || !body) return res.status(400).json({ error: 'invalid' });
  const n = await db.query(`SELECT count(*) AS total, count(*) FILTER (WHERE post_id=$2 AND applied) AS mine
    FROM comments WHERE user_id=$1 AND (created > now() - interval '1 day' OR post_id=$2)`, [u.id, id]);
  if (+n.rows[0].total >= 50 || (applied && +n.rows[0].mine)) return res.status(429).json({ error: 'limit' });
  await db.query('INSERT INTO comments(post_id,user_id,name,username,body,applied) VALUES($1,$2,$3,$4,$5,$6)',
    [id, u.id, u.first_name, u.username || null, body, applied]);
  // Tell the post owner inside Telegram
  if (String(post.user_id) !== String(u.id)) await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: post.user_id, text: `ባለሞያ: ${u.first_name} ${u.username ? '@' + u.username : ''}\n${post.title}\n${body}` })
  }).catch(console.error);
  res.json({ ok: true });
}));

// Private inbox: a chat is one post plus one other person, and only those two can read it
const PAIR = 'post_id=$1 AND ((from_id=$2 AND to_id=$3) OR (from_id=$3 AND to_id=$2))';
app.get('/api/inbox', auth, wrap(async (req, res) => res.json((await db.query(`
  SELECT DISTINCT ON (m.post_id, other) m.id, m.post_id, m.body, p.title,
    CASE WHEN m.from_id=$1 THEN m.to_id ELSE m.from_id END AS other,
    (SELECT from_name FROM messages x WHERE x.post_id=m.post_id AND x.to_id=$1 AND x.from_id IN (m.from_id,m.to_id) LIMIT 1) AS name,
    p.name AS owner,
    (SELECT count(*)::int FROM messages x WHERE x.post_id=m.post_id AND x.to_id=$1 AND x.from_id IN (m.from_id,m.to_id) AND NOT x.seen) AS unread
  FROM messages m JOIN posts p ON p.id=m.post_id WHERE $1 IN (m.from_id,m.to_id)
  ORDER BY m.post_id, other, m.id DESC`, [req.user.id])).rows.sort((a, b) => b.id - a.id))));

app.get('/api/chat/:post/:other', auth, wrap(async (req, res) => {
  const v = [parseInt(req.params.post) || 0, req.user.id, parseInt(req.params.other) || 0];
  await db.query('UPDATE messages SET seen=true WHERE post_id=$1 AND to_id=$2 AND from_id=$3', v);
  res.json((await db.query(`SELECT * FROM (SELECT * FROM messages WHERE ${PAIR} ORDER BY id DESC LIMIT 100) r ORDER BY id`, v)).rows);
}));

app.post('/api/chat/:post/:other', auth, wrap(async (req, res) => {
  const post = parseInt(req.params.post) || 0, other = parseInt(req.params.other) || 0, u = req.user;
  const body = String(req.body.body || '').trim().slice(0, 500);
  const p = (await db.query('SELECT user_id FROM posts WHERE id=$1', [post])).rows[0];
  if (!p || !body || other === u.id) return res.status(400).json({ error: 'invalid' });
  // Anyone may write to the owner; the owner may only answer people who wrote first
  if (+p.user_id !== other && !(+p.user_id === u.id &&
      (await db.query(`SELECT 1 FROM messages WHERE ${PAIR} LIMIT 1`, [post, u.id, other])).rowCount))
    return res.status(403).json({ error: 'forbidden' });
  const n = await db.query(`SELECT count(*) FROM messages WHERE from_id=$1 AND created > now() - interval '1 day'`, [u.id]);
  if (+n.rows[0].count >= 200) return res.status(429).json({ error: 'limit' });
  await db.query('INSERT INTO messages(post_id,from_id,to_id,from_name,body) VALUES($1,$2,$3,$4,$5)', [post, u.id, other, u.first_name, body]);
  await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: other, text: `ባለሞያ: ${u.first_name}\n${body}` })
  }).catch(console.error);
  res.json({ ok: true });
}));

// AI only turns the sentence into filters; results always come from real posts
const used = new Map();
app.post('/api/ai', auth, wrap(async (req, res) => {
  const k = req.user.id + new Date().toDateString();
  used.set(k, (used.get(k) || 0) + 1);
  if (used.get(k) > 20) return res.status(429).json({ error: 'limit' });
  const r = await fetch('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: OPENAI_MODEL, response_format: { type: 'json_object' }, messages: [
      { role: 'system', content: `Extract job search filters from Amharic or English. Reply in JSON: {"category": one of ${CATS} or null, "city": city spelled in the user's script or null, "minSalary": number in ETB or null, "period": "day"|"job"|"month" or null}` },
      { role: 'user', content: String(req.body.text || '').slice(0, 300) }] })
  });
  if (!r.ok) throw new Error(await r.text());
  const f = JSON.parse((await r.json()).choices[0].message.content);
  res.json(await find({ ...f, kind: 'job' }));
}));

app.listen(PORT);

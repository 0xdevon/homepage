// 留言板接口（Cloudflare Pages Function）
// 绑定：D1 数据库变量名 DB；环境变量 TURNSTILE_SECRET
// GET  /guestbook?before=<id>  → 已审核留言，每页 10 条（不含联系方式）
// POST /guestbook               → 新留言，默认 approved=0，审核后才公开

const PAGE_SIZE = 10;
const LIMITS = { name: 20, contact: 60, content: 500 };

const SCHEMA = `CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  contact TEXT,
  content TEXT NOT NULL,
  reply TEXT,
  approved INTEGER NOT NULL DEFAULT 0,
  ip_hash TEXT,
  created_at INTEGER NOT NULL
)`;

// 每个实例首次请求时建表，省掉手动迁移这一步
let ready;
const ensureTable = db => (ready ??= db.prepare(SCHEMA).run().catch(e => { ready = null; throw e; }));

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
});

export async function onRequestGet({ request, env }) {
  await ensureTable(env.DB);
  const before = Number(new URL(request.url).searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const { results } = await env.DB.prepare(
    'SELECT id, name, content, reply, created_at FROM messages WHERE approved = 1 AND id < ? ORDER BY id DESC LIMIT ?'
  ).bind(before, PAGE_SIZE + 1).all();

  const data = { items: results.slice(0, PAGE_SIZE), hasMore: results.length > PAGE_SIZE };
  if (!new URL(request.url).searchParams.has('before')) {
    data.total = (await env.DB.prepare('SELECT COUNT(*) AS n FROM messages WHERE approved = 1').first()).n;
  }
  return json(data);
}

export async function onRequestPost({ request, env }) {
  await ensureTable(env.DB);
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: '请求格式错误' }, 400);
  }

  const clean = v => String(v ?? '').trim();
  const name = clean(body.name);
  const contact = clean(body.contact);
  const content = clean(body.content);
  const len = s => [...s].length;

  if (!name || len(name) > LIMITS.name) return json({ error: `昵称需为 1-${LIMITS.name} 字` }, 400);
  if (!content || len(content) > LIMITS.content) return json({ error: `内容需为 1-${LIMITS.content} 字` }, 400);
  if (len(contact) > LIMITS.contact) return json({ error: `联系方式最多 ${LIMITS.contact} 字` }, 400);

  const ip = request.headers.get('CF-Connecting-IP') || '';
  const verify = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    body: new URLSearchParams({ secret: env.TURNSTILE_SECRET || '', response: clean(body.token), remoteip: ip })
  }).then(r => r.json()).catch(() => ({ success: false }));
  if (!verify.success) return json({ error: '人机验证未通过，请重试' }, 403);

  // 只存 IP 的哈希，用来限流：同一 IP 每分钟 1 条
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ip + (env.TURNSTILE_SECRET || '')));
  const ipHash = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
  const now = Date.now();
  const recent = await env.DB.prepare('SELECT 1 FROM messages WHERE ip_hash = ? AND created_at > ? LIMIT 1')
    .bind(ipHash, now - 60_000).first();
  if (recent) return json({ error: '发送太频繁，请稍后再试' }, 429);

  await env.DB.prepare('INSERT INTO messages (name, contact, content, ip_hash, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(name, contact || null, content, ipHash, now).run();
  return json({ ok: true });
}

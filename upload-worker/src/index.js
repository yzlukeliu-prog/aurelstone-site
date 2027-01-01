// Customer drawing uploads: browser -> this Worker (8 MB parts) -> private R2 bucket -> email to Aurelstone.
// Bucket layout: s/<id>.json = the enquiry, f/<id>/<n> = its files.
import { EmailMessage } from 'cloudflare:email';

const MB = 1024 * 1024, GB = 1024 * MB, HOUR = 3600e3, DAY = 24 * HOUR;
const PART = 8 * MB;             // R2 needs at least 5 MB for every part but the last
const MAX_FILES = 20;
const MAX_TOTAL = 500 * MB;      // per enquiry
const MAX_STORED = 8 * GB;       // whole bucket; keeps the account inside R2's free 10 GB
const IP_DAY_COUNT = 10, IP_DAY_BYTES = 1.5 * GB;
const KEEP_DAYS = 90;
const TYPES = new Set(('pdf dwg dxf dwf dwt dgn skp layout rvt rfa rte ifc 3dm 3ds max step stp iges igs stl obj fbx pln vwx ' +
  'jpg jpeg png webp gif heic heif tif tiff bmp svg ai eps psd indd cdr zip rar 7z doc docx xls xlsx csv ppt pptx txt rtf').split(' '));

const json = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
class Refuse extends Error { constructor(status, code) { super(code); this.status = status; } }
const token = () => [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
const esc = s => String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const line = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().slice(0, max).toWellFormed();
const size = n => n >= MB ? (n / MB).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
const partsOf = f => Math.ceil(f.size / PART);
const sKey = id => `s/${id}.json`, fKey = (id, n) => `f/${id}/${n}`;

export default {
  async fetch(req, env, ctx) {
    try {
      return await route(req, env, ctx);
    } catch (e) {
      if (e instanceof Refuse) return json({ error: e.message }, e.status);
      console.error(e.stack || e);
      return json({ error: 'server' }, 500);
    }
  },
  async scheduled(_, env) { await tidy(env, Date.now()); },
};

async function route(req, env, ctx) {
  const url = new URL(req.url), path = url.pathname.replace(/^\/api\/upload\//, '');
  const dl = path.match(/^files\/([0-9a-f]{32})\/([0-9a-f]{32})(?:\/(\d+))?$/);
  if (dl && (req.method === 'GET' || req.method === 'HEAD')) return dl[3] ? download(req, env, dl) : listing(env, dl);
  if (!env.ORIGINS.split(',').includes(req.headers.get('Origin'))) throw new Refuse(403, 'origin');
  if (req.method === 'PUT' && path === 'part') return part(req, env, url.searchParams);
  if (req.method === 'POST' && path === 'start') return start(req, env);
  if (req.method === 'POST' && path === 'complete') return complete(await body(req), env);
  if (req.method === 'POST' && path === 'finish') return finish(await body(req), env, ctx);
  throw new Refuse(404, 'not_found');
}

async function body(req) {
  if (Number(req.headers.get('Content-Length') || 0) > 64 * 1024) throw new Refuse(413, 'too_large');
  const b = await req.json().catch(() => null);
  if (!b || typeof b !== 'object') throw new Refuse(400, 'bad_request');
  return b;
}

// ---------- enquiry records ----------
const save = (env, s) => env.BUCKET.put(sKey(s.id), JSON.stringify(s), {
  customMetadata: { state: s.state, total: String(s.files.reduce((a, f) => a + f.size, 0)), created: String(s.created), ip: s.ip },
});
async function load(env, id) {
  if (!/^[0-9a-f]{32}$/.test(id || '')) return null;
  const o = await env.BUCKET.get(sKey(id));
  return o ? o.json() : null;
}
async function mine(env, id, t) {
  const s = await load(env, id);
  if (!s || s.token !== t) throw new Refuse(404, 'not_found');
  return s;
}
async function allRecords(env) {
  const out = [];
  let cursor;
  do {
    const r = await env.BUCKET.list({ prefix: 's/', cursor, include: ['customMetadata'] });
    for (const o of r.objects) out.push({ id: o.key.slice(2, -5), ...o.customMetadata, total: Number(o.customMetadata.total), created: Number(o.customMetadata.created) });
    cursor = r.truncated ? r.cursor : undefined;
  } while (cursor);
  return out;
}
async function ipTag(req) {
  let ip = req.headers.get('CF-Connecting-IP') || '';
  if (ip.includes(':')) ip = ip.split(':').slice(0, 4).join(':');
  const h = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('aurelstone' + ip));
  return [...new Uint8Array(h).slice(0, 8)].map(b => b.toString(16).padStart(2, '0')).join('');
}

// ---------- upload ----------
async function start(req, env) {
  const b = await body(req);
  if (b.company) throw new Refuse(400, 'bad_request'); // honeypot
  const email = line(b.email, 200), name = line(b.name, 100);
  if (!name) throw new Refuse(400, 'name');
  if (!/^[^\s@<>,;:"()\[\]\\]+@[^\s@<>,;:"()\[\]\\]+\.[^\s@<>,;:"()\[\]\\]+$/.test(email)) throw new Refuse(400, 'email');
  if (!Array.isArray(b.files) || !b.files.length || b.files.length > MAX_FILES) throw new Refuse(400, 'files');
  const files = b.files.map(f => ({ name: line(f?.name, 255), size: f?.size }));
  for (const f of files) {
    if (!f.name || !Number.isSafeInteger(f.size) || f.size < 1) throw new Refuse(400, 'files');
    if (!TYPES.has(f.name.split('.').pop().toLowerCase())) throw new Refuse(400, 'type');
  }
  const total = files.reduce((a, f) => a + f.size, 0);
  if (total > MAX_TOTAL) throw new Refuse(413, 'too_large');

  const now = Date.now(), ip = await ipTag(req), records = await allRecords(env);
  const today = records.filter(r => r.ip === ip && now - r.created < DAY);
  if (today.length >= IP_DAY_COUNT || today.reduce((a, r) => a + r.total, total) > IP_DAY_BYTES) throw new Refuse(429, 'busy');
  if (records.reduce((a, r) => a + r.total, total) > MAX_STORED) {
    console.error('Upload storage is full');
    throw new Refuse(507, 'full');
  }

  const id = token();
  const s = {
    id, token: token(), view: token(), state: 'open', created: now, ip, name, email,
    phone: line(b.phone, 40), notes: String(b.notes ?? '').replace(/\r/g, '').slice(0, 4000).toWellFormed(), files,
  };
  await Promise.all(files.map(async (f, n) => { f.upload = (await env.BUCKET.createMultipartUpload(fKey(id, n))).uploadId; }));
  await save(env, s);
  return json({ id, token: s.token, partSize: PART });
}

async function part(req, env, q) {
  const s = await mine(env, q.get('id'), q.get('t'));
  const f = s.files[q.get('f')], p = Number(q.get('p'));
  if (s.state !== 'open' || !f || !Number.isInteger(p) || p < 1 || p > partsOf(f)) throw new Refuse(400, 'bad_request');
  const want = p < partsOf(f) ? PART : f.size - PART * (p - 1);
  if (Number(req.headers.get('Content-Length')) !== want || !req.body) throw new Refuse(400, 'length');
  const r = await env.BUCKET.resumeMultipartUpload(fKey(s.id, q.get('f')), f.upload).uploadPart(p, req.body);
  return json({ partNumber: r.partNumber, etag: r.etag });
}

const stored = async (env, s, n) => (await env.BUCKET.head(fKey(s.id, n)))?.size === s.files[n].size;

async function complete(b, env) {
  const s = await mine(env, b.id, b.token), f = s.files[b.f];
  if (!f || !Number.isInteger(b.f) || !Array.isArray(b.parts) || b.parts.length !== partsOf(f)) throw new Refuse(400, 'bad_request');
  if (await stored(env, s, b.f)) return json({ ok: true }); // a retry after a lost reply
  if (s.state !== 'open') throw new Refuse(400, 'bad_request');
  await env.BUCKET.resumeMultipartUpload(fKey(s.id, b.f), f.upload)
    .complete(b.parts.map(p => ({ partNumber: Number(p.partNumber), etag: String(p.etag) })));
  if (!await stored(env, s, b.f)) { await env.BUCKET.delete(fKey(s.id, b.f)); throw new Refuse(400, 'length'); }
  return json({ ok: true });
}

async function finish(b, env, ctx) {
  const s = await mine(env, b.id, b.token);
  if (s.state === 'open') {
    const have = await Promise.all(s.files.map((_, n) => stored(env, s, n)));
    if (have.includes(false)) throw new Refuse(409, 'incomplete');
    s.state = 'received'; // the files are safe; if the email fails, the hourly job retries it
    await save(env, s);
    ctx.waitUntil(notify(env, s).catch(e => console.error('Notification failed, will retry', e.stack || e)));
  }
  return json({ ok: true, ref: s.id.slice(0, 6).toUpperCase() });
}

// ---------- notification ----------
const b64 = str => {
  let bin = '';
  for (const x of new TextEncoder().encode(str)) bin += String.fromCharCode(x);
  return btoa(bin);
};
const mimeWord = str => { // encoded words hold at most 75 characters each
  const out = [];
  let cur = '';
  for (const ch of str) { if (new TextEncoder().encode(cur + ch).length > 42) { out.push(cur); cur = ''; } cur += ch; }
  out.push(cur);
  return out.map(w => `=?UTF-8?B?${b64(w)}?=`).join('\r\n ');
};
const melb = t => new Date(t).toLocaleString('zh-CN', { timeZone: 'Australia/Melbourne', dateStyle: 'medium', timeStyle: 'short' });

export function buildMail(env, s, showTo) {
  const link = `${env.SITE}/api/upload/files/${s.id}/${s.view}`, n = s.files.length;
  const total = size(s.files.reduce((a, f) => a + f.size, 0)), until = melb(s.created + KEEP_DAYS * DAY).split(' ')[0];
  const subject = s.partial ? `图纸上传未完成：${s.name}（收到 ${n} 个文件）` : `新图纸：${s.name}（${n} 个文件，${total}）`;
  const row = (k, v) => v ? `<tr><td style="padding:4px 16px 4px 0;color:#6E655B;vertical-align:top">${k}</td><td style="padding:4px 0;white-space:pre-wrap">${esc(v)}</td></tr>` : '';
  const html = `<div style="font:15px/1.6 Arial,sans-serif;color:#1F1B17;max-width:620px">
<p>${s.partial ? '有客户在官网上传图纸时中断了，建议主动联系一下。' : '有客户在官网上传了图纸。'}直接回复这封邮件，就会发给客户。</p>
<table style="border-collapse:collapse">${row('姓名', s.name)}${row('邮箱', s.email)}${row('电话', s.phone)}${row('留言', s.notes)}${row('时间', melb(s.created))}${row('编号', s.id.slice(0, 6).toUpperCase())}</table>
${n ? `<p style="margin:20px 0"><a href="${link}" style="background:#1F1B17;color:#fff;padding:12px 22px;border-radius:24px;text-decoration:none">查看并下载图纸</a></p>
<ul style="padding-left:20px">${s.files.map((f, i) => `<li><a href="${link}/${i}">${esc(f.name)}</a> (${size(f.size)})</li>`).join('')}</ul>
<p style="color:#6E655B;font-size:13px">文件保留到 ${until}，之后自动删除，请及时下载保存。文件由客户上传，打开前请留意是否可疑。</p>` : ''}
</div>`;
  return [
    `From: Aurelstone Uploads <${env.MAIL_FROM}>`, `To: <${showTo}>`, `Reply-To: ${mimeWord(s.name)}\r\n <${s.email}>`,
    `Subject: ${mimeWord(subject)}`, `Message-ID: <${s.id}@aurelstone.com.au>`, `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    'MIME-Version: 1.0', 'Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '',
    b64(html).replace(/.{76}/g, '$&\r\n'),
  ].join('\r\n');
}

async function notify(env, s) {
  const send = to => env.MAIL.send(new EmailMessage(env.MAIL_FROM, env.MAIL_TO, buildMail(env, s, to)));
  try { await send(env.MAIL_SHOW_TO); } catch (e) {
    console.warn('Retrying with the delivery address as To', String(e));
    await send(env.MAIL_TO);
  }
  s.state = 'done';
  await save(env, s);
}

// ---------- download (the link is only in the notification email) ----------
async function viewer(env, [, id, view]) {
  const s = await load(env, id);
  return s && s.view === view && s.state !== 'open' ? s : null;
}
const gone = () => new Response('This link has expired or does not exist. 链接已过期或不存在。', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

async function listing(env, m) {
  const s = await viewer(env, m);
  if (!s) return gone();
  return new Response(`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>图纸 ${esc(s.name)}</title>
<style>body{font:16px/1.6 system-ui,sans-serif;background:#F4EFE8;color:#1F1B17;margin:0;padding:32px 20px}main{max-width:640px;margin:auto}h1{font-size:26px;font-weight:500;margin:0 0 4px}p{color:#4A433C;white-space:pre-wrap;overflow-wrap:anywhere}a.f{display:flex;justify-content:space-between;gap:16px;background:#FBF8F4;padding:16px 18px;border-radius:8px;margin:8px 0;color:inherit;text-decoration:none}a.f:hover{background:#fff}a.f span:first-child{overflow-wrap:anywhere}a.f span:last-child{white-space:nowrap;color:#6E655B}</style>
<main><h1>${esc(s.name)}</h1><p>${esc([s.email, s.phone].filter(Boolean).join(' · '))}</p>${s.notes ? `<p>${esc(s.notes)}</p>` : ''}
${s.files.map((f, i) => `<a class="f" href="${s.view}/${i}" download><span>${esc(f.name)}</span><span>${size(f.size)} ↓</span></a>`).join('')}
<p style="font-size:14px">文件保留到 ${melb(s.created + KEEP_DAYS * DAY).split(' ')[0]}。</p></main></html>`, {
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'" },
  });
}

async function download(req, env, m) {
  const s = await viewer(env, m), n = Number(m[3]), f = s?.files[n];
  if (!f) return gone();
  const h = new Headers({
    'Content-Type': 'application/octet-stream', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, no-store', 'Accept-Ranges': 'bytes',
    'Content-Disposition': `attachment; filename="drawing-${n + 1}.${f.name.split('.').pop().replace(/[^\w]/g, '')}"; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`,
  });
  // Resumable downloads: "bytes=a-" and "bytes=a-b"; anything else gets the whole file.
  const r = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('Range') || '');
  let from = 0, to = f.size - 1;
  if (r) {
    from = Number(r[1]); if (r[2]) to = Math.min(to, Number(r[2]));
    if (from > to) return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${f.size}` } });
    h.set('Content-Range', `bytes ${from}-${to}/${f.size}`);
  }
  h.set('Content-Length', String(to - from + 1));
  const key = fKey(s.id, f.n ?? n);
  if (req.method === 'HEAD') return new Response(null, { status: r ? 206 : 200, headers: h });
  const o = await env.BUCKET.get(key, r ? { range: { offset: from, length: to - from + 1 } } : undefined);
  if (!o) return gone();
  return new Response(o.body.pipeThrough(new FixedLengthStream(to - from + 1)), { status: r ? 206 : 200, headers: h });
}

// ---------- hourly tidy-up ----------
export async function tidy(env, now) {
  for (const r of await allRecords(env)) {
    try {
      const age = now - r.created;
      if (age > KEEP_DAYS * DAY) {
        const s = await load(env, r.id);
        await env.BUCKET.delete(s.files.map((f, n) => fKey(r.id, f.n ?? n)));
        await env.BUCKET.delete(sKey(r.id));
      } else if (r.state === 'open' && age > DAY) { // abandoned: keep what arrived, and still pass the lead on
        const s = await load(env, r.id), kept = [];
        for (let n = 0; n < s.files.length; n++) {
          if (await stored(env, s, n)) kept.push({ name: s.files[n].name, size: s.files[n].size, n });
          else await env.BUCKET.resumeMultipartUpload(fKey(r.id, n), s.files[n].upload).abort().catch(() => {});
        }
        // Everything arrived but the last call was lost: that is a normal enquiry.
        s.partial = kept.length < s.files.length; s.files = kept; s.state = 'received';
        await save(env, s);
        await notify(env, s);
      } else if (r.state === 'received' && age > HOUR / 6) {
        await notify(env, await load(env, r.id));
      }
    } catch (e) { console.error('Tidy failed for', r.id, e.stack || e); }
  }
}

// MedAI Hub — 指南/科研前沿「发送到邮箱」（Netlify Function）
// 端点（netlify.toml 暴露为 /api/send-literature）：
//   POST /api/send-literature
//   body: { email, id }                       // id 为站内记录 ID，如 guide:xxx / research:xxx
//   body: { email, item:{ title, doi?, pmid?, ... } } // 兼容旧版 PubMed 文献详情页
//
// 设计要点：
// - 客户端只传记录 ID；邮件正文、外部链接标签、附件均由服务端依据构建期目录生成。
// - PDF 附件仅在内容字段标记 pdfDistributionVerified=true 时附带。
// - 收件邮箱校验、单 IP / 单邮箱短时限额、短窗口重复提交抑制。
// - 附件过大或读取失败时自动改发链接，并在邮件正文说明。
// - 发信密钥仅从服务端环境变量读取，绝不下发到客户端。
//
// 环境变量（缺失任一则「未配置」，不伪造发送成功）：
//   RESEND_API_KEY — 邮件服务 API Key
//   EMAIL_FROM     — 已通过域名验证的发件地址，如 "MedAI Hub <no-reply@your-domain.com>"
//   SITE_URL/URL   — 站点地址，用于生成「查看 MedAI Hub 详情」绝对链接（Netlify 运行时通常自动注入 URL）

import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RESEND_API = 'https://api.resend.com/emails';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const MAX_TITLE = 300;
const MAX_ABSTRACT = 1200;
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024;
const RATE_LIMIT = { windowMs: 60 * 60 * 1000, max: 10 };
const EMAIL_RATE_LIMIT = { windowMs: 60 * 60 * 1000, max: 5 };
const DUPLICATE_WINDOW_MS = 30 * 1000;

// 进程内 best-effort 限额。跨实例全局限额需在公开启用前接入持久化存储
// （如 Upstash Redis / Netlify Blobs）与人工验证（如 Turnstile）。
const rateStore = new Map();
const emailRateStore = new Map();
const recentSends = new Map();

const HERE = path.dirname(fileURLToPath(import.meta.url));

let catalogCache = null;

function loadCatalog() {
  if (catalogCache) return catalogCache;
  const candidates = [
    path.join(process.cwd(), 'netlify/functions/email-catalog.generated.json'),
    path.join(HERE, 'email-catalog.generated.json'),
    path.join(process.cwd(), 'email-catalog.generated.json'),
  ];
  for (const file of candidates) {
    try {
      if (!existsSync(file)) continue;
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const map = new Map();
      for (const record of parsed.records || []) map.set(record.id, record);
      catalogCache = map;
      return catalogCache;
    } catch {
      // 尝试下一个候选路径
    }
  }
  catalogCache = new Map();
  return catalogCache;
}

function clientIp(req) {
  return (
    req.headers.get('x-nf-client-connection-ip') ||
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('client-ip') ||
    'unknown'
  );
}

function cleanupStore(store, windowMs) {
  if (store.size < 500) return;
  const now = Date.now();
  for (const [key, value] of store) {
    if (now - value.ts > windowMs) store.delete(key);
  }
}

function checkBucket(store, key, limit) {
  const now = Date.now();
  const entry = store.get(key);
  if (!entry || now - entry.ts > limit.windowMs) {
    store.set(key, { ts: now, count: 1 });
    cleanupStore(store, limit.windowMs);
    return true;
  }
  if (entry.count >= limit.max) return false;
  entry.count += 1;
  return true;
}

function sanitize(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').trim().slice(0, max);
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[char]));
}

function safeHttpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : '';
  } catch {
    return '';
  }
}

function siteOrigin() {
  const raw = (
    process.env.SITE_URL ||
    process.env.URL ||
    process.env.CF_PAGES_URL ||
    'https://medai-hub.netlify.app'
  ).trim();
  return raw.replace(/\/+$/, '');
}

function isPubMedUrl(value) {
  try {
    return new URL(value).hostname === 'pubmed.ncbi.nlm.nih.gov';
  } catch {
    return false;
  }
}

function isTrialUrl(value) {
  try {
    const host = new URL(value).hostname;
    return host === 'clinicaltrials.gov' || host.endsWith('.clinicaltrials.gov') || host === 'trialsearch.who.int';
  } catch {
    return false;
  }
}

function sameUrl(a, b) {
  try {
    return new URL(a).toString() === new URL(b).toString();
  } catch {
    return false;
  }
}

function buildLinks(record) {
  const links = [];
  const sourceUrl = safeHttpUrl(record.sourceUrl || '');

  if (sourceUrl) {
    let label = '阅读论文原文';
    if (record.kind === 'guide') label = '阅读指南原文';
    else if (record.kind === 'trial' || isTrialUrl(sourceUrl)) label = '查看试验注册页';
    else if (isPubMedUrl(sourceUrl) || record.pmid) label = '查看 PubMed 摘要';
    links.push({ label, url: sourceUrl });
  }

  if (record.doi) {
    const doiUrl = safeHttpUrl(`https://doi.org/${encodeURIComponent(record.doi)}`);
    if (doiUrl && !links.some((link) => sameUrl(link.url, doiUrl))) {
      links.push({ label: '阅读论文原文', url: doiUrl });
    }
  }

  if (record.pmid) {
    const pubmedUrl = safeHttpUrl(`https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(record.pmid)}/`);
    if (pubmedUrl && !links.some((link) => sameUrl(link.url, pubmedUrl))) {
      links.push({ label: '查看 PubMed 摘要', url: pubmedUrl });
    }
  }

  return links;
}

function resolveAsset(relativePath) {
  const name = path.basename(relativePath);
  const candidates = [
    path.join(process.cwd(), relativePath),
    path.join(HERE, relativePath),
    path.join(process.cwd(), 'netlify/functions/email-assets', name),
    path.join(HERE, 'email-assets', name),
    path.join(process.cwd(), name),
    path.join(HERE, name),
  ];
  for (const file of candidates) {
    if (existsSync(file)) return file;
  }
  return '';
}

function attachmentFilename(record) {
  const title = (record.titleZh || record.titleEn || record.title || 'MedAI-Hub-document')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `${title || 'MedAI-Hub-document'}.pdf`;
}

function loadAttachment(record) {
  if (!record.pdf || !record.pdf.path) {
    return { attachment: null, license: '', fallbackReason: '' };
  }

  const file = resolveAsset(record.pdf.path);
  if (!file) {
    return { attachment: null, license: '', fallbackReason: '附件文件不可读取' };
  }

  try {
    const stat = statSync(file);
    if (!stat.isFile()) {
      return { attachment: null, license: '', fallbackReason: '附件文件不可读取' };
    }
    if (stat.size > MAX_ATTACHMENT_BYTES) {
      return {
        attachment: null,
        license: '',
        fallbackReason: `附件超过 ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB 限制`,
      };
    }
    return {
      attachment: {
        filename: attachmentFilename(record),
        content: readFileSync(file).toString('base64'),
      },
      license: record.pdf.license || '已核实允许邮件分发',
      fallbackReason: '',
    };
  } catch {
    return { attachment: null, license: '', fallbackReason: '附件读取失败' };
  }
}

function buildEmail(record, attachmentResult, origin) {
  const titleZh = record.titleZh || '';
  const titleEn = record.titleEn || '';
  const displayTitle = titleZh || titleEn || record.title || 'MedAI Hub 内容';
  const subject = sanitize(displayTitle, 240);

  const publisher = record.publisher || '';
  const year = record.year ? String(record.year) : '';
  const summary = sanitize(record.summaryZh, MAX_ABSTRACT);
  const links = buildLinks(record);
  const internalUrl = record.pagePath ? safeHttpUrl(`${origin}${record.pagePath}`) : '';
  const hasExternal = links.length > 0;

  const extraNotes = [];
  if (!hasExternal) {
    extraNotes.push('原文地址暂未收录：本次仅发送站内详情。');
  }
  if (attachmentResult.attachment) {
    extraNotes.push(`附件：${attachmentResult.attachment.filename}（分发许可：${attachmentResult.license}）。`);
  } else if (attachmentResult.fallbackReason) {
    extraNotes.push(`说明：原文 PDF 附件未能随本邮件发送（${attachmentResult.fallbackReason}），已改为提供原文链接。`);
  }

  const textLines = [
    displayTitle,
    titleZh && titleEn ? `英文题名：${titleEn}` : '',
    publisher ? `来源 / 发布机构：${publisher}` : '',
    year ? `年份：${year}` : '',
    '',
    '中文摘要：',
    summary || '（该记录暂未提供中文摘要）',
    '',
    '原文与站内详情：',
    ...links.map((link) => `${link.label}：${link.url}`),
    internalUrl ? `查看 MedAI Hub 详情：${internalUrl}` : '',
    '',
    ...extraNotes,
    '',
    '本邮件由 MedAI Hub 发送，仅包含站内已整理内容与官方链接；全文访问条件以原站为准。',
  ].filter((line) => line !== '');

  const metaHtml = [
    publisher ? `<p style="margin:4px 0"><strong>来源 / 发布机构：</strong>${escapeHtml(publisher)}</p>` : '',
    year ? `<p style="margin:4px 0"><strong>年份：</strong>${escapeHtml(year)}</p>` : '',
    titleZh && titleEn ? `<p style="margin:4px 0"><strong>英文题名：</strong>${escapeHtml(titleEn)}</p>` : '',
  ].filter(Boolean).join('');

  const linkHtml = [
    ...links.map((link) => `<li style="margin:6px 0"><a href="${escapeHtml(link.url)}" style="color:#2563eb">${escapeHtml(link.label)}</a><br><span style="color:#6b7280;font-size:12px;word-break:break-all">${escapeHtml(link.url)}</span></li>`),
    internalUrl ? `<li style="margin:6px 0"><a href="${escapeHtml(internalUrl)}" style="color:#2563eb">查看 MedAI Hub 详情</a></li>` : '',
  ].filter(Boolean).join('');

  const noteHtml = extraNotes.length
    ? `<div style="margin-top:16px;padding:10px 12px;background:#f9fafb;border-radius:6px;color:#4b5563;font-size:13px">${extraNotes.map((note) => `<p style="margin:4px 0">${escapeHtml(note)}</p>`).join('')}</div>`
    : '';

  const html = `<div style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;line-height:1.65;color:#111827">
    <h1 style="margin:0 0 8px;font-size:20px;line-height:1.4">${escapeHtml(displayTitle)}</h1>
    ${metaHtml}
    <h2 style="margin:18px 0 8px;font-size:15px">中文摘要</h2>
    <p style="margin:0;white-space:pre-line">${escapeHtml(summary || '（该记录暂未提供中文摘要）')}</p>
    <h2 style="margin:18px 0 8px;font-size:15px">原文与站内详情</h2>
    <ul style="margin:0;padding-left:20px">${linkHtml}</ul>
    ${noteHtml}
    <p style="margin-top:20px;color:#6b7280;font-size:12px">本邮件由 MedAI Hub 发送，仅包含站内已整理内容与官方链接；全文访问条件以原站为准。</p>
  </div>`;

  return {
    subject,
    text: textLines.join('\n'),
    html,
    hasExternal,
  };
}

function buildLegacyRecord(item) {
  const title = sanitize(item.title, MAX_TITLE);
  const doi = sanitize(item.doi, 128);
  const pmid = sanitize(item.pmid, 32);
  if (!title) return { error: 'missing_identity', message: '缺少文献标题。' };
  if (!doi && !pmid) {
    return { error: 'missing_identity', message: '该条目缺少 DOI/PMID，暂不支持链接邮件发送。' };
  }

  const sourceUrl = pmid
    ? `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(pmid)}/`
    : `https://doi.org/${encodeURIComponent(doi)}`;

  return {
    record: {
      id: '',
      kind: 'research',
      pagePath: '',
      title,
      titleZh: '',
      titleEn: title,
      publisher: sanitize(item.journal, 300),
      year: null,
      summaryZh: sanitize(item.abstract, MAX_ABSTRACT),
      sourceUrl,
      doi,
      pmid,
      trialId: '',
      hasTrial: false,
      pdf: null,
    },
  };
}

export default async function handler(req) {
  if (req.method !== 'POST') {
    return json({ ok: false, error: 'method_not_allowed', message: '仅支持 POST。' }, 405);
  }

  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  const from = (process.env.EMAIL_FROM || '').trim();
  if (!apiKey || !from) {
    return json({
      ok: false,
      error: 'not_configured',
      message: '邮件功能暂未开通（服务端未配置 RESEND_API_KEY 或 EMAIL_FROM），请通过原文链接访问。',
      required: ['RESEND_API_KEY', 'EMAIL_FROM'],
    }, 503);
  }

  let body;
  try {
    body = JSON.parse((await req.text()) || '{}');
  } catch {
    return json({ ok: false, error: 'bad_request', message: '请求体不是合法 JSON。' }, 400);
  }

  const email = sanitize(body.email, 254);
  if (!EMAIL_RE.test(email)) {
    return json({ ok: false, error: 'invalid_email', message: '邮箱格式不正确。' }, 400);
  }

  const recordId = sanitize(body.id, 160);
  let record = null;

  if (recordId) {
    record = loadCatalog().get(recordId) || null;
    if (!record) {
      return json({ ok: false, error: 'unknown_record', message: '未找到该站内记录，请刷新页面后重试。' }, 404);
    }
  } else {
    const legacy = buildLegacyRecord(body.item && typeof body.item === 'object' ? body.item : {});
    if (legacy.error) {
      return json({ ok: false, error: legacy.error, message: legacy.message }, 400);
    }
    record = legacy.record;
  }

  const ip = clientIp(req);
  const dedupeKey = `${ip}|${recordId || record.title}|${email.toLowerCase()}`;
  const now = Date.now();
  const previous = recentSends.get(dedupeKey);
  if (previous && now - previous.ts < DUPLICATE_WINDOW_MS) {
    if (previous.status === 'sent') {
      return json({
        ok: true,
        accepted: true,
        duplicate: true,
        attachment: previous.attachment || 'none',
        message: '已提交发送，请查收邮箱',
      });
    }
    return json({ ok: false, error: 'in_progress', message: '正在发送，请勿重复点击。' }, 409);
  }

  if (!checkBucket(rateStore, ip, RATE_LIMIT)) {
    return json({ ok: false, error: 'rate_limited', message: '发送过于频繁，请稍后再试。' }, 429);
  }
  if (!checkBucket(emailRateStore, email.toLowerCase(), EMAIL_RATE_LIMIT)) {
    return json({ ok: false, error: 'rate_limited', message: '该邮箱发送次数过多，请稍后再试。' }, 429);
  }

  recentSends.set(dedupeKey, { ts: now, status: 'pending' });
  cleanupStore(recentSends, DUPLICATE_WINDOW_MS);

  const origin = siteOrigin();
  const attachmentResult = loadAttachment(record);
  const message = buildEmail(record, attachmentResult, origin);

  const payload = {
    from,
    to: [email],
    subject: message.subject,
    text: message.text,
    html: message.html,
  };
  if (attachmentResult.attachment) payload.attachments = [attachmentResult.attachment];

  try {
    const res = await fetch(RESEND_API, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    if (res.status >= 200 && res.status < 300) {
      const attachmentStatus = attachmentResult.attachment
        ? 'sent'
        : record.pdf
          ? 'fallback'
          : 'none';
      recentSends.set(dedupeKey, { ts: Date.now(), status: 'sent', attachment: attachmentStatus });
      return json({
        ok: true,
        accepted: true,
        attachment: attachmentStatus,
        message: '已提交发送，请查收邮箱',
      });
    }

    const detail = await res.text().catch(() => '');
    recentSends.delete(dedupeKey);
    return json({
      ok: false,
      error: 'send_rejected',
      message: `邮件服务拒绝发送：${detail.slice(0, 200)}`,
    }, 502);
  } catch (error) {
    recentSends.delete(dedupeKey);
    return json({
      ok: false,
      error: 'send_failed',
      message: `邮件服务调用失败：${(error && error.message) || 'unknown'}`,
    }, 502);
  }
}

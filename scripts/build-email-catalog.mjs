#!/usr/bin/env node
// 生成服务端邮件内容目录：只暴露站内已发布记录的白名单字段。
// 客户端只传记录 ID，服务端据此生成邮件正文与附件，避免接受任意正文/URL。
//
// 输出：netlify/functions/email-catalog.generated.json（构建期生成，不入库）
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUIDES_DIR = path.join(ROOT, 'src/content/guides');
const RESEARCH_JSON = path.join(ROOT, 'src/data/auto/research.json');
const RESEARCH_ZH_JSON = path.join(ROOT, 'src/data/manual/research-zh.json');
const OUTPUT = path.join(ROOT, 'netlify/functions/email-catalog.generated.json');

const HAN_RE = /[\u3400-\u9fff]/;

function isChineseText(text) {
  return HAN_RE.test(String(text || ''));
}

function parseFrontmatter(text) {
  if (!text.startsWith('---')) return {};
  const end = text.indexOf('\n---', 3);
  if (end === -1) return {};
  const raw = text.slice(3, end).replace(/\r/g, '');
  const result = {};
  for (const line of raw.split('\n')) {
    if (!line || /^\s/.test(line) || line.trim().startsWith('#')) continue;
    const match = line.match(/^([A-Za-z][A-Za-z0-9]*):\s*(.*)$/);
    if (!match) continue;
    const [, key, rawValue] = match;
    const value = rawValue.trim();
    if (value === '') continue;
    if (value.startsWith('"') && value.endsWith('"')) {
      try {
        result[key] = JSON.parse(value);
      } catch {
        result[key] = value.slice(1, -1);
      }
    } else if (value.startsWith("'") && value.endsWith("'")) {
      result[key] = value.slice(1, -1).replace(/''/g, "'");
    } else if (value === 'true' || value === 'false') {
      result[key] = value === 'true';
    } else if (/^-?\d+(\.\d+)?$/.test(value)) {
      result[key] = Number(value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function yearOf(value) {
  const match = String(value || '').match(/(19|20)\d{2}/);
  return match ? Number(match[0]) : null;
}

function guideRecord(fileName) {
  const slug = fileName.replace(/\.md$/, '');
  const frontmatter = parseFrontmatter(readFileSync(path.join(GUIDES_DIR, fileName), 'utf8'));
  if (!frontmatter.title || frontmatter.draft === true) return null;

  const title = String(frontmatter.title);
  const titleIsZh = isChineseText(title);
  const pdfFile = typeof frontmatter.pdfFile === 'string' ? frontmatter.pdfFile.trim() : '';
  const pdfVerified = frontmatter.pdfDistributionVerified === true;

  return {
    id: `guide:${slug}`,
    kind: 'guide',
    pagePath: `/guides/${slug}`,
    title,
    titleZh: titleIsZh ? title : '',
    titleEn: titleIsZh ? '' : title,
    publisher: String(frontmatter.organization || ''),
    year: typeof frontmatter.year === 'number' ? frontmatter.year : yearOf(frontmatter.year),
    summaryZh: String(frontmatter.description || ''),
    sourceUrl: String(frontmatter.sourceUrl || ''),
    doi: '',
    pmid: '',
    trialId: '',
    hasTrial: false,
    pdf: pdfVerified && pdfFile ? {
      path: pdfFile,
      license: String(frontmatter.pdfLicense || '已核实允许邮件分发'),
    } : null,
  };
}

function researchRecords() {
  const items = JSON.parse(readFileSync(RESEARCH_JSON, 'utf8'));
  const zhItems = JSON.parse(readFileSync(RESEARCH_ZH_JSON, 'utf8'));
  const zhMap = new Map();
  for (const item of zhItems) {
    if (item && item.key) zhMap.set(item.key, item);
  }

  return items
    .filter((item) => item && item.contentType !== 'resource')
    .map((item) => {
      const key = item.pmid
        ? `pmid:${item.pmid}`
        : item.trialId
          ? `trial:${item.trialId}`
          : `id:${item.id}`;
      const zh = zhMap.get(key);
      const title = String(item.title || '');
      const titleZh = String(item.titleZh || zh?.titleZh || '');
      const coreFindings = String(item.coreFindings || '');
      const summaryZh = String(item.abstractZh || zh?.abstractZh || (isChineseText(coreFindings) ? coreFindings : ''));
      const hasTrialOnly = Boolean(item.trialId) && !item.pmid && !item.doi;

      return {
        id: `research:${item.id}`,
        kind: hasTrialOnly ? 'trial' : 'research',
        pagePath: `/research/${item.id}`,
        title,
        titleZh,
        titleEn: titleZh && titleZh === title ? '' : title,
        publisher: String(item.sourceName || ''),
        year: yearOf(item.publishTime),
        summaryZh,
        sourceUrl: String(item.sourceUrl || ''),
        doi: String(item.doi || ''),
        pmid: String(item.pmid || ''),
        trialId: String(item.trialId || ''),
        hasTrial: Boolean(item.trialId),
        pdf: null,
      };
    });
}

const records = [
  ...readdirSync(GUIDES_DIR)
    .filter((name) => name.endsWith('.md') && name !== 'TEMPLATE.md')
    .map(guideRecord)
    .filter(Boolean),
  ...researchRecords(),
];

// 去重：同一 ID 只保留第一条
const seen = new Set();
const unique = records.filter((record) => {
  if (seen.has(record.id)) return false;
  seen.add(record.id);
  return true;
});

mkdirSync(path.dirname(OUTPUT), { recursive: true });
const body = JSON.stringify({ generatedAt: new Date().toISOString(), records: unique }, null, 2);
writeFileSync(OUTPUT, body + '\n', 'utf8');
console.log(`[email-catalog] ${unique.length} records -> ${path.relative(ROOT, OUTPUT)}`);

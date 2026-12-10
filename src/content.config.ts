import { defineCollection, z } from 'astro:content';

// 抗感染指南与临床证据：Markdown 知识库（人工维护，受保护）
// 多维分类架构对齐 Evidence Navigator 体系（PRD 7.1 / 7.2）
const guides = defineCollection({
  type: 'content',
  schema: ({ image }) =>
    z.object({
      title: z.string(),                          // 指南/证据名称
      organization: z.string(),                   // 发布组织（如 IDSA/ATS/中华医学会）
      year: z.number(),                           // 发布年份
      version: z.string(),                        // 版本号
      sourceUrl: z.string().url().optional(),      // 原文链接（raw_materials 本地解析可缺省）
      reviewDate: z.string(),                     // 整理审核日期（ISO，如 2026-11-01）

      // —— 邮件分发 PDF（仅登记已核实允许邮件分发的原文）——
      pdfFile: z.string().optional(),             // 相对仓库根目录的 PDF 路径（如 netlify/functions/email-assets/xxx.pdf）
      pdfLicense: z.string().optional(),          // 分发许可说明（如 CC BY-NC，需署名/非商业）
      pdfDistributionVerified: z.boolean().default(false), // 是否已核实允许邮件分发；false 时不附带 PDF

      // —— 多维分类（均为多选标签）——

      // 1) 指南共识（Type）：指南 / 专家共识 / 推荐依据
      docType: z.array(z.string()).default([]),
      // 2) 致病菌与耐药菌（Pathogen / Resistance）
      //    真菌类 + 耐药菌类 + 混合感染
      pathogens: z.array(z.string()).default([]),
      // 3) 感染部位与临床场景（Infection Site / Scene）
      infectionSites: z.array(z.string()).default([]),
      // 4) 特殊人群与器官支持（Special Population）：CRRT / ECMO / ARDS
      specialPopulations: z.array(z.string()).default([]),
      // 5) 医学影像与诊断（Imaging & Diagnosis）：肺部 CT / 影像鉴别 / TDM
      imagingDiagnosis: z.array(z.string()).default([]),
      // 6) 疗效与安全性比较（Comparison Dimensions）
      comparisons: z.array(z.string()).default([]),

      // —— A2 新增字段（全部 optional / 带默认值，向后兼容）——
      guidelineVersion: z.string().optional(),            // 新规范版本（旧 version 保留）
      infectionSyndromes: z.array(z.string()).default([]), // 感染综合征（含 ARDS）
      clinicalScenarios: z.array(z.string()).default([]),  // 临床场景（含 CRRT/ECMO）
      preventionManagement: z.array(z.string()).default([]), // 感染预防与管理
      susceptibilityStandards: z.array(z.string()).default([]), // 药敏标准/耐药监测
      evidenceQuality: z.string().optional(),             // 证据质量（原文分级或「原文未评估」）
      recommendationGrade: z.string().optional(),         // 推荐等级（原文分级）

      // —— 版本关联（可选，用于新旧版指南互链）——
      supersedes: z.string().optional(),                  // 本版所替代的旧版 slug
      supersededBy: z.string().optional(),                // 已替代本版的新版 slug
      relatedGuides: z.array(z.string()).default([]),     // 同主题相关指南 slug（不做替代关系判断）
      versionLabel: z.string().optional(),                // 页面展示的版本状态，如“当前版（2026）”“旧版（2021）”

      // —— 兼容旧字段 ——
      syndromes: z.array(z.string()).default([]), // 适用综合征/临床问题
      antibioticClasses: z.array(z.string()).default([]), // 抗菌药物分类
      tags: z.array(z.string()).default([]),      // 标签
      description: z.string().default(''),        // 摘要
      cover: image().optional(),                  // 封面图（可选）
      draft: z.boolean().default(false),          // 草稿标记
    }),
});

const drugLabels = defineCollection({
  type: 'content',
  schema: z.object({
    drugName: z.string(),
    brandNames: z.array(z.string()).default([]),
    manufacturer: z.string(),
    dosageForm: z.string(),
    strengths: z.array(z.string()).default([]),
    atcCode: z.string().optional(),
    antibioticClass: z.string(),
    indications: z.array(z.string()).default([]),
    contraindications: z.array(z.string()).default([]),
    specialPopulations: z.array(z.string()).default([]),
    renalAdjustment: z.boolean().default(false),
    hepaticAdjustment: z.boolean().default(false),
    drugInteractions: z.array(z.string()).default([]),
    preparation: z.string().default(''),
    sourceUrl: z.string().url(),
    reviewDate: z.string(),
    tags: z.array(z.string()).default([]),
    description: z.string().default(''),
    draft: z.boolean().default(false),
  }),
});

export const collections = {
  guides,
  'drug-labels': drugLabels,
};

/**
 * 静态 section 注册口径（设计 §7 定案，S12 实测）：
 * name = `strata:context-policy`，order = 700（空档位于 TEAM_POLICY(600)
 * 与 PTC_ONLY(800) 之间，宿主内置 order 全表逐一核对无占用）。
 * 文本为四类不变内容（哲学/工具用法/摘要规范/恢复面），动态数字不进 system。
 */
import { getPromptTexts, type PromptLocale } from './text.js';

/** section name 定案值（S12）。 */
export const STRATA_SECTION_NAME = 'strata:context-policy';

/** section order 定案值（S12：700 未被占用）。 */
export const STRATA_SECTION_ORDER = 700;

/** 插件静态 section 的最小结构（宿主 PromptSection 形状的子集，注册时整对象传入）。 */
export interface StrataSection {
  name: typeof STRATA_SECTION_NAME;
  order: typeof STRATA_SECTION_ORDER;
  text: string;
}

export function createStrataSection(locale: PromptLocale): StrataSection {
  return {
    name: STRATA_SECTION_NAME,
    order: STRATA_SECTION_ORDER,
    text: getPromptTexts(locale).section,
  };
}

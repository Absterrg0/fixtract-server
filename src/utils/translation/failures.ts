/**
 * What the admin translation overview shows about work that did not succeed,
 * and which part of the work a run covers. Shared by the CMS documents and the
 * catalogue/project translation memory.
 */

/** `all`: everything that is missing, outdated or failed. */
export const TRANSLATION_RUN_SCOPES = ["all", "missing", "failed"] as const;
export type TranslationRunScope = (typeof TRANSLATION_RUN_SCOPES)[number];

export function isTranslationRunScope(value: unknown): value is TranslationRunScope {
  return (TRANSLATION_RUN_SCOPES as readonly unknown[]).includes(value);
}

export interface TranslationFailureExample {
  /** Title of the CMS item, or the start of the text. */
  label: string;
  /** CMS items only: the original, to open it in the editor. */
  id?: string;
  /** Language it could not be translated into (CMS), or that was detected (texts). */
  locale?: string;
}

export interface TranslationFailureGroup {
  code: string;
  reason: string;
  count: number;
  /** The first few, so an admin can find them. */
  examples: TranslationFailureExample[];
}

export const MAX_FAILURE_EXAMPLES = 5;

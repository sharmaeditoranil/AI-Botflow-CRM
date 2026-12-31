'use client';

import { useTranslations } from 'next-intl';
import { AlertTriangle } from 'lucide-react';

import { Button } from '@/components/ui/button';

interface NameFallbackNoticeProps {
  type: string;
  value: string;
  fallback?: string;
  /** Switch the variable to fixed text holding what was typed. */
  onUseAsFixedText: (text: string) => void;
}

/** A sentence or a link typed as the fallback of a name variable. */
export function isMessageTypedAsNameFallback(
  type: string,
  value: string,
  fallback?: string,
): boolean {
  if (type !== 'field' || (value !== 'name' && value !== 'first_name')) {
    return false;
  }
  const text = fallback?.trim() ?? '';
  return text.length > 30 || /https?:\/\/|www\./i.test(text);
}

/**
 * The fallback only reaches contacts without a name; everyone else gets
 * their own name in that spot. Details or a link typed there are almost
 * always meant for everybody, so say so before the broadcast goes out.
 */
export function NameFallbackNotice({
  type,
  value,
  fallback,
  onUseAsFixedText,
}: NameFallbackNoticeProps) {
  const t = useTranslations('Broadcasts.wizard.personalize');
  if (!isMessageTypedAsNameFallback(type, value, fallback)) return null;

  return (
    <div
      role="alert"
      className="flex flex-col gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 sm:flex-row sm:items-center sm:justify-between dark:text-amber-300"
    >
      <span className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
        {t('nameFallbackWarning')}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0"
        onClick={() => onUseAsFixedText(fallback?.trim() ?? '')}
      >
        {t('useAsFixedText')}
      </Button>
    </div>
  );
}

'use client';

import { useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';

interface SharedNumber {
  id: string;
  phone: string;
  name: string;
  connected: boolean;
}

/**
 * Last step of Meta Embedded Signup when the shared account has several
 * numbers: Meta doesn't report which one was picked, so we ask here.
 * Opens on ?choose_number=true (set by the signup callback).
 */
export function ChooseNumberDialog({ onConnected }: { onConnected: () => void }) {
  const t = useTranslations('Settings.whatsappNumbers');
  const [numbers, setNumbers] = useState<SharedNumber[] | null>(null);
  const [chosen, setChosen] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('choose_number') !== 'true') return;
    window.history.replaceState({}, document.title, window.location.pathname + '?tab=whatsapp');
    fetch('/api/whatsapp/embedded-signup/number')
      .then(async (res) => {
        const data = await res.json();
        if (!res.ok) throw new Error(data.error);
        setNumbers(data.numbers);
      })
      .catch((err) => toast.error(err instanceof Error && err.message ? err.message : t('actionFailed')));
  }, [t]);

  async function connect() {
    setSaving(true);
    try {
      const res = await fetch('/api/whatsapp/embedded-signup/number', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumberId: chosen }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);
      setNumbers(null);
      toast.success(t('chooseDone', { phone: data.phone }));
      onConnected();
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t('actionFailed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog open={numbers !== null} onOpenChange={(open) => !open && !saving && setNumbers(null)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('chooseTitle')}</DialogTitle>
          <DialogDescription>{t('chooseDesc')}</DialogDescription>
        </DialogHeader>
        <RadioGroup value={chosen} onValueChange={(v) => setChosen(String(v))} aria-label={t('chooseTitle')}>
          {(numbers ?? []).map((n) => (
            <label
              key={n.id}
              className="flex cursor-pointer items-center gap-3 rounded-lg border border-border px-3 py-2.5 has-data-checked:border-primary/50 has-data-checked:bg-primary/5"
            >
              <RadioGroupItem value={n.id} />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-foreground">{n.phone}</span>
                {n.name && <span className="block truncate text-xs text-muted-foreground">{n.name}</span>}
              </span>
              {n.connected && <span className="text-xs text-muted-foreground">{t('chooseAlready')}</span>}
            </label>
          ))}
        </RadioGroup>
        <DialogFooter>
          <Button onClick={connect} disabled={!chosen || saving}>
            {saving && <Loader2 className="size-4 animate-spin" />}
            {t('chooseConnect')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

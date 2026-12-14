'use client';

import { useState, useEffect, useCallback } from 'react';
import { toast } from 'sonner';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  ArrowRight,
  ArrowLeftRight,
  Plus,
  Trash2,
  Tags,
  Loader2,
  Check,
  Users,
} from 'lucide-react';
import { cn } from '@/lib/utils';

interface TagWithCount {
  id: string;
  name: string;
  color: string;
  contact_count: number;
}

interface BulkTagEditDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedContactIds: string[];
  activeFilterTagIds: string[];
  onCompleted: () => void;
}

type TabMode = 'replace' | 'add' | 'remove';

export function BulkTagEditDialog({
  open,
  onOpenChange,
  selectedContactIds,
  activeFilterTagIds,
  onCompleted,
}: BulkTagEditDialogProps) {
  const [mode, setMode] = useState<TabMode>('replace');
  const [tags, setTags] = useState<TagWithCount[]>([]);
  const [totalContacts, setTotalContacts] = useState(0);
  const [loadingTags, setLoadingTags] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Replace tab state
  const [fromTagId, setFromTagId] = useState('');
  const [toTagId, setToTagId] = useState('');
  const [replaceScope, setReplaceScope] = useState<'all_with_tag' | 'selected'>('all_with_tag');
  const [newReplaceTagName, setNewReplaceTagName] = useState('');

  // Add tab state
  const [addTagIds, setAddTagIds] = useState<string[]>([]);
  const [newAddTagName, setNewAddTagName] = useState('');
  const [addScope, setAddScope] = useState<'selected' | 'filtered_tags' | 'all'>('all');

  // Remove tab state
  const [removeTagIds, setRemoveTagIds] = useState<string[]>([]);
  const [removeScope, setRemoveScope] = useState<'selected' | 'filtered_tags' | 'all'>('all');

  const hasSelected = selectedContactIds.length > 0;
  const hasFilterTags = activeFilterTagIds.length > 0;

  const loadTagCounts = useCallback(async () => {
    try {
      setLoadingTags(true);
      const res = await fetch('/api/contacts/bulk-tags');
      const data = await res.json();
      if (res.ok && Array.isArray(data.tags)) {
        setTags(data.tags);
        setTotalContacts(Number(data.totalContacts || 0));
      }
    } catch (err) {
      console.error('[BulkTagEditDialog] Failed to load tags:', err);
    } finally {
      setLoadingTags(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    void loadTagCounts();
    // Smart default scopes when opening
    setReplaceScope(hasSelected ? 'selected' : 'all_with_tag');
    setAddScope(hasSelected ? 'selected' : hasFilterTags ? 'filtered_tags' : 'all');
    setRemoveScope(hasSelected ? 'selected' : 'all');
    // Pre-select active filter tag as source tag for quick 1-click replace
    if (activeFilterTagIds.length === 1) {
      setFromTagId(activeFilterTagIds[0]);
    }
  }, [open, hasSelected, hasFilterTags, activeFilterTagIds, loadTagCounts]);

  const toggleId = (list: string[], id: string, setter: (next: string[]) => void) => {
    setter(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  };

  const fromTag = tags.find((t) => t.id === fromTagId) || null;
  const toTag = tags.find((t) => t.id === toTagId) || null;

  const canSubmit = (() => {
    if (submitting || loadingTags) return false;
    if (mode === 'replace') {
      const hasTarget = Boolean(toTagId || newReplaceTagName.trim());
      if (!fromTagId || !hasTarget) return false;
      if (!newReplaceTagName.trim() && fromTagId === toTagId) return false;
      if (replaceScope === 'selected' && !hasSelected) return false;
      return true;
    }
    if (mode === 'add') {
      if (addTagIds.length === 0 && !newAddTagName.trim()) return false;
      if (addScope === 'selected' && !hasSelected) return false;
      if (addScope === 'filtered_tags' && !hasFilterTags) return false;
      return true;
    }
    if (removeTagIds.length === 0) return false;
    if (removeScope === 'selected' && !hasSelected) return false;
    if (removeScope === 'filtered_tags' && !hasFilterTags) return false;
    return true;
  })();

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    try {
      let payload: Record<string, unknown>;
      if (mode === 'replace') {
        payload = {
          action: 'replace',
          scope: replaceScope,
          fromTagId,
          toTagId: newReplaceTagName.trim() ? undefined : toTagId,
          newTagName: newReplaceTagName.trim() || undefined,
          contactIds: replaceScope === 'selected' ? selectedContactIds : undefined,
        };
      } else if (mode === 'add') {
        payload = {
          action: 'add',
          scope: addScope,
          tagIds: addTagIds,
          newTagName: newAddTagName.trim() || undefined,
          contactIds: addScope === 'selected' ? selectedContactIds : undefined,
          filterTagIds: addScope === 'filtered_tags' ? activeFilterTagIds : undefined,
        };
      } else {
        payload = {
          action: 'remove',
          scope: removeScope,
          tagIds: removeTagIds,
          contactIds: removeScope === 'selected' ? selectedContactIds : undefined,
          filterTagIds: removeScope === 'filtered_tags' ? activeFilterTagIds : undefined,
        };
      }

      const res = await fetch('/api/contacts/bulk-tags', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        toast.error(data.error || 'Bulk tag update failed');
        return;
      }

      const count = Number(data.affectedContacts || 0);
      if (mode === 'replace') {
        const targetLabel = data.createdTag?.name || toTag?.name || 'new tag';
        toast.success(
          count > 0
            ? `Moved ${count.toLocaleString('en-IN')} contacts from "${fromTag?.name}" → "${targetLabel}"`
            : `No matching contacts found with tag "${fromTag?.name}"`,
        );
      } else if (mode === 'add') {
        toast.success(
          count > 0
            ? `Added tags to ${count.toLocaleString('en-IN')} contacts`
            : 'No matching contacts found to update',
        );
      } else {
        toast.success(
          count > 0
            ? `Removed selected tag(s) from ${count.toLocaleString('en-IN')} contacts`
            : 'No matching contacts had those tag(s)',
        );
      }

      // Reset inputs and notify parent
      setNewReplaceTagName('');
      setNewAddTagName('');
      setAddTagIds([]);
      setRemoveTagIds([]);
      onCompleted();
      onOpenChange(false);
    } catch (err: any) {
      toast.error(err?.message || 'Network error while updating tags');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl bg-card border-border text-foreground">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base font-bold">
            <span className="inline-flex size-8 items-center justify-center rounded-lg bg-primary/15 text-primary">
              <Tags className="size-4" />
            </span>
            Bulk Tag Edit
          </DialogTitle>
          <DialogDescription className="text-xs text-muted-foreground">
            Move contacts from one tag to another, or add / remove tags across all contacts in one click.
          </DialogDescription>
        </DialogHeader>

        {/* Mode Tabs */}
        <div className="grid grid-cols-3 gap-1.5 rounded-xl bg-muted/60 p-1 border border-border/60">
          <button
            type="button"
            onClick={() => setMode('replace')}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition-all cursor-pointer',
              mode === 'replace'
                ? 'bg-primary text-primary-foreground shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <ArrowLeftRight className="size-3.5" />
            Replace / Move
          </button>
          <button
            type="button"
            onClick={() => setMode('add')}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition-all cursor-pointer',
              mode === 'add'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Plus className="size-3.5" />
            Bulk Add
          </button>
          <button
            type="button"
            onClick={() => setMode('remove')}
            className={cn(
              'flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-semibold transition-all cursor-pointer',
              mode === 'remove'
                ? 'bg-rose-600 text-white shadow-xs'
                : 'text-muted-foreground hover:text-foreground',
            )}
          >
            <Trash2 className="size-3.5" />
            Bulk Remove
          </button>
        </div>

        {loadingTags ? (
          <div className="flex items-center justify-center py-10 text-muted-foreground gap-2 text-xs">
            <Loader2 className="size-4 animate-spin" />
            Loading tags &amp; contact counts...
          </div>
        ) : (
          <div className="space-y-4 py-1 max-h-[58vh] overflow-y-auto pr-1">
            {/* ================= TAB 1: REPLACE / MOVE TAG ================= */}
            {mode === 'replace' && (
              <div className="space-y-4">
                {/* Scope */}
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-muted-foreground">Apply to</label>
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setReplaceScope('all_with_tag')}
                      className={cn(
                        'flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all cursor-pointer',
                        replaceScope === 'all_with_tag'
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'border-border bg-background/60 text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <Users className="size-3.5 shrink-0 text-primary" />
                      <span>All contacts with source tag</span>
                    </button>
                    <button
                      type="button"
                      disabled={!hasSelected}
                      onClick={() => setReplaceScope('selected')}
                      className={cn(
                        'flex items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed',
                        replaceScope === 'selected'
                          ? 'border-primary bg-primary/10 text-foreground'
                          : 'border-border bg-background/60 text-muted-foreground hover:text-foreground',
                      )}
                    >
                      <Check className="size-3.5 shrink-0 text-primary" />
                      <span>Selected contacts ({selectedContactIds.length})</span>
                    </button>
                  </div>
                </div>

                {/* Source Tag -> Target Tag */}
                <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto_1fr] gap-3 items-start">
                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-foreground">
                      From Tag (हटाने वाला टैग)
                    </label>
                    <select
                      value={fromTagId}
                      onChange={(e) => setFromTagId(e.target.value)}
                      className="w-full h-9 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40"
                    >
                      <option value="">-- Select source tag --</option>
                      {tags.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name} ({t.contact_count.toLocaleString('en-IN')})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="hidden sm:flex items-center justify-center pt-7 text-muted-foreground">
                    <ArrowRight className="size-4" />
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold text-foreground">
                      To Tag (नया / बदलने वाला टैग)
                    </label>
                    <select
                      value={toTagId}
                      disabled={Boolean(newReplaceTagName.trim())}
                      onChange={(e) => setToTagId(e.target.value)}
                      className="w-full h-9 rounded-lg border border-border bg-background px-2.5 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-primary/40 disabled:opacity-50"
                    >
                      <option value="">-- Select target tag --</option>
                      {tags
                        .filter((t) => t.id !== fromTagId)
                        .map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name} ({t.contact_count.toLocaleString('en-IN')})
                          </option>
                        ))}
                    </select>
                    <Input
                      value={newReplaceTagName}
                      onChange={(e) => setNewReplaceTagName(e.target.value)}
                      placeholder="Or type a brand-new tag name..."
                      className="h-8 text-xs bg-background"
                    />
                  </div>
                </div>

                {/* Live summary */}
                {fromTag && (toTag || newReplaceTagName.trim()) && (
                  <div className="rounded-xl border border-primary/30 bg-primary/10 px-3.5 py-2.5 text-xs text-foreground">
                    {replaceScope === 'selected' ? (
                      <>
                        Selected contacts having{' '}
                        <strong className="font-bold">&quot;{fromTag.name}&quot;</strong> will be moved to{' '}
                        <strong className="font-bold">
                          &quot;{newReplaceTagName.trim() || toTag?.name}&quot;
                        </strong>
                        .
                      </>
                    ) : (
                      <>
                        All{' '}
                        <strong className="font-bold">
                          {fromTag.contact_count.toLocaleString('en-IN')} contacts
                        </strong>{' '}
                        with <strong className="font-bold">&quot;{fromTag.name}&quot;</strong> will be moved to{' '}
                        <strong className="font-bold">
                          &quot;{newReplaceTagName.trim() || toTag?.name}&quot;
                        </strong>
                        .
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* ================= TAB 2: BULK ADD TAGS ================= */}
            {mode === 'add' && (
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-muted-foreground">Apply to</label>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <button
                      type="button"
                      disabled={!hasSelected}
                      onClick={() => setAddScope('selected')}
                      className={cn(
                        'rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed',
                        addScope === 'selected'
                          ? 'border-emerald-500 bg-emerald-500/10 text-foreground'
                          : 'border-border bg-background/60 text-muted-foreground hover:text-foreground',
                      )}
                    >
                      Selected ({selectedContactIds.length})
                    </button>
                    <button
                      type="button"
                      disabled={!hasFilterTags}
                      onClick={() => setAddScope('filtered_tags')}
                      className={cn(
                        'rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed',
                        addScope === 'filtered_tags'
                          ? 'border-emerald-500 bg-emerald-500/10 text-foreground'
                          : 'border-border bg-background/60 text-muted-foreground hover:text-foreground',
                      )}
                    >
                      Filtered tag(s) ({activeFilterTagIds.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setAddScope('all')}
                      className={cn(
                        'rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all cursor-pointer',
                        addScope === 'all'
                          ? 'border-emerald-500 bg-emerald-500/10 text-foreground'
                          : 'border-border bg-background/60 text-muted-foreground hover:text-foreground',
                      )}
                    >
                      All Contacts ({totalContacts.toLocaleString('en-IN')})
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-xs font-semibold text-foreground">
                    Select tags to add ({addTagIds.length} selected)
                  </label>
                  <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto p-2 rounded-xl border border-border bg-background/50">
                    {tags.length === 0 ? (
                      <span className="text-xs text-muted-foreground p-1">
                        No existing tags yet — create one below.
                      </span>
                    ) : (
                      tags.map((t) => {
                        const active = addTagIds.includes(t.id);
                        return (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => toggleId(addTagIds, t.id, setAddTagIds)}
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-all cursor-pointer',
                              active
                                ? 'border-emerald-500 bg-emerald-500/15 text-foreground ring-1 ring-emerald-500/40'
                                : 'border-border bg-card text-muted-foreground hover:text-foreground',
                            )}
                          >
                            <span
                              className="size-2 rounded-full shrink-0"
                              style={{ backgroundColor: t.color }}
                            />
                            <span>{t.name}</span>
                            <span className="text-[10px] opacity-70">({t.contact_count})</span>
                            {active && <Check className="size-3 text-emerald-500" />}
                          </button>
                        );
                      })
                    )}
                  </div>
                  <Input
                    value={newAddTagName}
                    onChange={(e) => setNewAddTagName(e.target.value)}
                    placeholder="Optional: create & add a new tag name..."
                    className="h-9 text-xs bg-background"
                  />
                </div>
              </div>
            )}

            {/* ================= TAB 3: BULK REMOVE TAGS ================= */}
            {mode === 'remove' && (
              <div className="space-y-4">
                <div className="space-y-1.5">
                  <label className="text-xs font-semibold text-muted-foreground">Remove from</label>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <button
                      type="button"
                      disabled={!hasSelected}
                      onClick={() => setRemoveScope('selected')}
                      className={cn(
                        'rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed',
                        removeScope === 'selected'
                          ? 'border-rose-500 bg-rose-500/10 text-foreground'
                          : 'border-border bg-background/60 text-muted-foreground hover:text-foreground',
                      )}
                    >
                      Selected ({selectedContactIds.length})
                    </button>
                    <button
                      type="button"
                      disabled={!hasFilterTags}
                      onClick={() => setRemoveScope('filtered_tags')}
                      className={cn(
                        'rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed',
                        removeScope === 'filtered_tags'
                          ? 'border-rose-500 bg-rose-500/10 text-foreground'
                          : 'border-border bg-background/60 text-muted-foreground hover:text-foreground',
                      )}
                    >
                      Filtered tag(s) ({activeFilterTagIds.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setRemoveScope('all')}
                      className={cn(
                        'rounded-xl border px-3 py-2 text-left text-xs font-medium transition-all cursor-pointer',
                        removeScope === 'all'
                          ? 'border-rose-500 bg-rose-500/10 text-foreground'
                          : 'border-border bg-background/60 text-muted-foreground hover:text-foreground',
                      )}
                    >
                      All Contacts ({totalContacts.toLocaleString('en-IN')})
                    </button>
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-xs font-semibold text-foreground">
                    Select tags to remove ({removeTagIds.length} selected)
                  </label>
                  <div className="flex flex-wrap gap-1.5 max-h-44 overflow-y-auto p-2 rounded-xl border border-border bg-background/50">
                    {tags.length === 0 ? (
                      <span className="text-xs text-muted-foreground p-1">No tags found.</span>
                    ) : (
                      tags.map((t) => {
                        const active = removeTagIds.includes(t.id);
                        return (
                          <button
                            key={t.id}
                            type="button"
                            onClick={() => toggleId(removeTagIds, t.id, setRemoveTagIds)}
                            className={cn(
                              'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-all cursor-pointer',
                              active
                                ? 'border-rose-500 bg-rose-500/15 text-foreground ring-1 ring-rose-500/40'
                                : 'border-border bg-card text-muted-foreground hover:text-foreground',
                            )}
                          >
                            <span
                              className="size-2 rounded-full shrink-0"
                              style={{ backgroundColor: t.color }}
                            />
                            <span>{t.name}</span>
                            <span className="text-[10px] opacity-70">({t.contact_count})</span>
                            {active && <Check className="size-3 text-rose-500" />}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>

                {removeTagIds.length > 0 && (
                  <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-foreground">
                    This will remove <strong>{removeTagIds.length}</strong> tag(s) from{' '}
                    <strong>
                      {removeScope === 'selected'
                        ? `${selectedContactIds.length} selected contacts`
                        : removeScope === 'filtered_tags'
                        ? 'all contacts matching current tag filter'
                        : 'ALL contacts in your account'}
                    </strong>
                    . (Contacts themselves will NOT be deleted.)
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        <DialogFooter className="gap-2">
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button
            type="button"
            disabled={!canSubmit}
            onClick={() => void handleSubmit()}
            className={cn(
              mode === 'remove'
                ? 'bg-rose-600 hover:bg-rose-700 text-white'
                : mode === 'add'
                ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                : 'bg-primary hover:bg-primary/90 text-primary-foreground',
            )}
          >
            {submitting && <Loader2 className="size-4 mr-1.5 animate-spin" />}
            {mode === 'replace'
              ? 'Move / Replace Tag'
              : mode === 'add'
              ? 'Apply Tags'
              : 'Remove Tags'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

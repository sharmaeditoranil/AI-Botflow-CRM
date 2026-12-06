'use client';

import { useState, useEffect } from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  Settings,
  Save,
  Loader2,
  PlugZap,
  CreditCard,
  Mail,
  ShieldCheck,
  AlertCircle,
  Bot,
  Wallet,
  HardDrive,
  ArrowRight,
} from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export default function SuperAdminSettingsPage() {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState({
    meta_app_id: '',
    meta_app_secret: '',
    meta_config_id: '',
    meta_extended_credit_id: '',
    meta_system_user_token: '',
    razorpay_key_id: '',
    razorpay_key_secret: '',
    razorpay_webhook_secret: '',
    google_client_id: '',
    google_client_secret: '',
    google_places_api_key: '',
    admin_openai_api_key: '',
    admin_gemini_api_key: '',
    admin_ai_model: 'gpt-4o-mini',
    support_email: 'support@aibotflow.in',
    support_phone: '',
    wallet_system_enabled: true,
    wallet_rate_marketing: 0.85,
    wallet_rate_utility: 0.15,
    wallet_rate_service: 0.35,
    wallet_rate_auth: 0.15,
  });

  useEffect(() => {
    fetch('/api/super-admin/settings')
      .then((res) => res.json())
      .then((data) => {
        if (data && data.settings) {
          setForm({
            meta_app_id: data.settings.meta_app_id || '',
            meta_app_secret: data.settings.meta_app_secret || '',
            meta_config_id: data.settings.meta_config_id || '',
            meta_extended_credit_id: data.settings.meta_extended_credit_id || '',
            meta_system_user_token: data.settings.meta_system_user_token || '',
            razorpay_key_id: data.settings.razorpay_key_id || '',
            razorpay_key_secret: data.settings.razorpay_key_secret || '',
            razorpay_webhook_secret: data.settings.razorpay_webhook_secret || '',
            google_client_id: data.settings.google_client_id || '',
            google_client_secret: data.settings.google_client_secret || '',
            google_places_api_key: data.settings.google_places_api_key || '',
            admin_openai_api_key: data.settings.admin_openai_api_key || '',
            admin_gemini_api_key: data.settings.admin_gemini_api_key || '',
            admin_ai_model: data.settings.admin_ai_model || 'gpt-4o-mini',
            support_email: data.settings.support_email || 'support@aibotflow.in',
            support_phone: data.settings.support_phone || '',
            wallet_system_enabled: data.settings.wallet_system_enabled !== false,
            wallet_rate_marketing: Number(data.settings.wallet_rate_marketing ?? 0.85),
            wallet_rate_utility: Number(data.settings.wallet_rate_utility ?? 0.15),
            wallet_rate_service: Number(data.settings.wallet_rate_service ?? 0.35),
            wallet_rate_auth: Number(data.settings.wallet_rate_auth ?? 0.15),
          });
        }
      })
      .catch((err) => console.error('Error fetching settings:', err))
      .finally(() => setLoading(false));
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      const res = await fetch('/api/super-admin/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });

      const data = await res.json();
      if (res.ok && data.success) {
        toast.success(data.message || 'Operational credentials saved successfully!');
      } else {
        toast.error(data.error || 'Failed to save settings.');
      }
    } catch (err: any) {
      toast.error(err.message || 'Error saving settings.');
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <form onSubmit={handleSave} className="space-y-6">
      {/* Meta Tech Provider Settings */}
      <Card className="border-border bg-card">
        <CardHeader>
          <div className="flex items-center gap-2">
            <PlugZap className="h-5 w-5 text-[#1877F2]" />
            <div>
              <CardTitle className="text-base font-bold text-foreground">
                Meta Tech Provider (Embedded Signup)
              </CardTitle>
              <CardDescription className="text-xs text-muted-foreground">
                Credentials from your Meta Developer App used to allow customers to 1-click connect their WABA on{' '}
                <strong>https://dash.aibotflow.in</strong>.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1">
              <Label className="text-muted-foreground">Meta App ID (15-16 digits)</Label>
              <Input
                placeholder="e.g. 1163705176837211"
                value={form.meta_app_id}
                onChange={(e) => setForm({ ...form, meta_app_id: e.target.value })}
                className={`border-border bg-muted ${
                  form.meta_app_id && !/^\d+$/.test(form.meta_app_id.trim()) ? 'border-destructive' : ''
                }`}
              />
              <span className="text-[10px] text-muted-foreground block">
                From developers.facebook.com (App ID number, not your email).
              </span>
            </div>
            <div className="space-y-1">
              <Label className="text-muted-foreground">Meta App Secret</Label>
              <Input
                type="password"
                placeholder="32-character hex secret"
                value={form.meta_app_secret}
                onChange={(e) => setForm({ ...form, meta_app_secret: e.target.value })}
                className="border-border bg-muted"
              />
              <span className="text-[10px] text-muted-foreground block">
                From App settings ➔ Basic (not your FB account password).
              </span>
            </div>
            <div className="space-y-1">
              <Label className="text-muted-foreground">Embedded Signup Config ID</Label>
              <Input
                placeholder="e.g. 987654321098765"
                value={form.meta_config_id}
                onChange={(e) => setForm({ ...form, meta_config_id: e.target.value })}
                className="border-border bg-muted"
              />
              <span className="text-[10px] text-muted-foreground block">
                WhatsApp Embedded Signup Configuration ID.
              </span>
            </div>
            <div className="space-y-1">
              <Label className="text-muted-foreground">Meta Extended Credit Line ID (Bina Card Model)</Label>
              <Input
                placeholder="e.g. 1234567890123456"
                value={form.meta_extended_credit_id}
                onChange={(e) => setForm({ ...form, meta_extended_credit_id: e.target.value })}
                className="border-border bg-muted"
              />
              <span className="text-[10px] text-muted-foreground block">
                From Business Settings ➔ Payments ➔ Extended Credit. Automatically attaches your credit line to customer WABAs!
              </span>
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label className="text-muted-foreground">Meta System User Access Token (Admin)</Label>
              <Input
                type="password"
                placeholder="EAAL... (Permanent System User Token)"
                value={form.meta_system_user_token}
                onChange={(e) => setForm({ ...form, meta_system_user_token: e.target.value })}
                className="border-border bg-muted"
              />
              <span className="text-[10px] text-muted-foreground block">
                From Business Settings ➔ Users ➔ System Users (Requires business_management &amp; whatsapp_business_messaging).
              </span>
            </div>
          </div>
          {form.meta_app_id && !/^\d+$/.test(form.meta_app_id.trim()) && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 p-2.5 text-xs text-amber-500 flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0" />
              <span>
                <strong>Warning:</strong> Meta App ID must be a numeric ID (e.g. 15-16 digits from developers.facebook.com), not an email address. Entering an email will cause Meta to show &quot;Invalid app ID&quot;.
              </span>
            </div>
          )}
          <div className="rounded-lg border border-border/80 bg-muted/40 p-3 text-[11px] text-muted-foreground">
            <strong>Webhook URL for Meta App:</strong>{' '}
            <code className="text-primary font-semibold">https://dash.aibotflow.in/api/whatsapp/webhook</code>
          </div>
        </CardContent>
      </Card>

      {/* Razorpay Gateway Settings */}
      <Card className="border-border bg-card">
        <CardHeader>
          <div className="flex items-center gap-2">
            <CreditCard className="h-5 w-5 text-emerald-400" />
            <div>
              <CardTitle className="text-base font-bold text-foreground">
                Razorpay Payment Gateway
              </CardTitle>
              <CardDescription className="text-xs text-muted-foreground">
                Live / Test API keys from Razorpay Dashboard (Settings ➔ API Keys).
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1">
              <Label className="text-muted-foreground">Razorpay Key ID</Label>
              <Input
                placeholder="rzp_live_... or rzp_test_..."
                value={form.razorpay_key_id}
                onChange={(e) => setForm({ ...form, razorpay_key_id: e.target.value })}
                className="border-border bg-muted"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-muted-foreground">Razorpay Key Secret</Label>
              <Input
                type="password"
                placeholder="••••••••••••••••"
                value={form.razorpay_key_secret}
                onChange={(e) => setForm({ ...form, razorpay_key_secret: e.target.value })}
                className="border-border bg-muted"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-muted-foreground">Razorpay Webhook Secret</Label>
              <Input
                type="password"
                placeholder="Webhook secret for signature"
                value={form.razorpay_webhook_secret}
                onChange={(e) => setForm({ ...form, razorpay_webhook_secret: e.target.value })}
                className="border-border bg-muted"
              />
            </div>
          </div>
          <div className="rounded-lg border border-border/80 bg-muted/40 p-3 text-[11px] text-muted-foreground">
            <strong>Webhook URL for Razorpay:</strong>{' '}
            <code className="text-primary font-semibold">https://dash.aibotflow.in/api/webhooks/razorpay</code>
          </div>
        </CardContent>
      </Card>

      {/* Prepaid WhatsApp Wallet & Per-Message Rates */}
      <Card className="border-border bg-card">
        <CardHeader>
          <div className="flex items-center gap-2">
            <div className="flex size-6 items-center justify-center rounded-lg bg-emerald-500/10 text-emerald-500">
              <Wallet className="size-4" />
            </div>
            <div>
              <CardTitle className="text-base font-bold text-foreground">
                Prepaid WhatsApp Wallet & Per-Message Credit Pricing
              </CardTitle>
              <CardDescription className="text-xs text-muted-foreground">
                Eliminate the need for customers to add credit cards on Meta. Customers recharge in INR via Razorpay and credits are deducted automatically.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          <div className="flex items-center justify-between rounded-xl border border-border/80 bg-muted/30 p-3.5">
            <div>
              <span className="font-semibold text-foreground text-sm block">
                Enable Prepaid Wallet System
              </span>
              <span className="text-xs text-muted-foreground">
                When enabled, accounts must maintain positive wallet balance to send broadcasts and automated messages.
              </span>
            </div>
            <label className="relative inline-flex items-center cursor-pointer">
              <input
                type="checkbox"
                checked={form.wallet_system_enabled}
                onChange={(e) => setForm({ ...form, wallet_system_enabled: e.target.checked })}
                className="sr-only peer"
              />
              <div className="w-11 h-6 bg-muted peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-emerald-500"></div>
            </label>
          </div>

          <div className="grid gap-4 sm:grid-cols-4 pt-2">
            <div className="space-y-1">
              <Label className="text-muted-foreground">Marketing (₹ / msg)</Label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.wallet_rate_marketing}
                onChange={(e) => setForm({ ...form, wallet_rate_marketing: Number(e.target.value) })}
                className="border-border bg-muted font-bold text-foreground"
              />
              <span className="text-[10px] text-muted-foreground">Meta Base ~₹0.78 + Margin</span>
            </div>

            <div className="space-y-1">
              <Label className="text-muted-foreground">Utility / Orders (₹ / msg)</Label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.wallet_rate_utility}
                onChange={(e) => setForm({ ...form, wallet_rate_utility: Number(e.target.value) })}
                className="border-border bg-muted font-bold text-foreground"
              />
              <span className="text-[10px] text-muted-foreground">Meta Base ~₹0.12 + Margin</span>
            </div>

            <div className="space-y-1">
              <Label className="text-muted-foreground">Auth / OTP (₹ / msg)</Label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.wallet_rate_auth}
                onChange={(e) => setForm({ ...form, wallet_rate_auth: Number(e.target.value) })}
                className="border-border bg-muted font-bold text-foreground"
              />
              <span className="text-[10px] text-muted-foreground">Meta Base ~₹0.12 + Margin</span>
            </div>

            <div className="space-y-1">
              <Label className="text-muted-foreground">Service Chat (₹ / msg)</Label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.wallet_rate_service}
                onChange={(e) => setForm({ ...form, wallet_rate_service: Number(e.target.value) })}
                className="border-border bg-muted font-bold text-foreground"
              />
              <span className="text-[10px] text-muted-foreground">24hr customer chat window</span>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Google Cloud API & Business Profile (GMB) Credentials */}
      <Card className="border-border bg-card">
        <CardHeader>
          <div className="flex items-center gap-2">
            <div className="flex size-6 items-center justify-center rounded-lg bg-blue-500/10 text-blue-400">
              <span className="font-bold text-xs">G</span>
            </div>
            <div>
              <CardTitle className="text-base font-bold text-foreground">
                Google Business Profile (GMB) OAuth API
              </CardTitle>
              <CardDescription className="text-xs text-muted-foreground">
                OAuth 2.0 Web Application credentials from Google Cloud Console used for 1-click Google Business Profile connect.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label className="text-muted-foreground">Google Client ID</Label>
              <Input
                placeholder="e.g. 123456789-xxx.apps.googleusercontent.com"
                value={form.google_client_id}
                onChange={(e) => setForm({ ...form, google_client_id: e.target.value })}
                className="border-border bg-muted"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-muted-foreground">Google Client Secret</Label>
              <Input
                type="password"
                placeholder="••••••••••••••••"
                value={form.google_client_secret}
                onChange={(e) => setForm({ ...form, google_client_secret: e.target.value })}
                className="border-border bg-muted"
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label className="text-muted-foreground">
                Master Google Places API (New) Key — For Live Position Map (All Users)
              </Label>
              <Input
                type="password"
                placeholder="AIzaSy... (Set once here — works automatically for all CRM accounts)"
                value={form.google_places_api_key}
                onChange={(e) => setForm({ ...form, google_places_api_key: e.target.value })}
                className="border-border bg-muted font-mono text-xs"
              />
              <span className="text-[10px] text-muted-foreground block">
                Google Cloud Console ➔ APIs &amp; Services ➔ Library ➔ Enable &quot;Places API (New)&quot; ➔ Credentials ➔ Create API Key. End-users will never be asked for any API key.
              </span>
            </div>
          </div>
          <div className="rounded-lg border border-border/80 bg-muted/40 p-3 text-[11px] text-muted-foreground space-y-1">
            <p>
              <strong>Authorized Redirect URI for Google Console:</strong>{' '}
              <code className="text-primary font-semibold">https://dash.aibotflow.in/api/google/oauth/callback</code>
            </p>
            <p className="text-[10px] text-muted-foreground/80">
              Enable &quot;My Business Account Management API&quot;, &quot;My Business Business Information API&quot;, &amp; &quot;Places API (New)&quot; in your Google Cloud project.
            </p>
          </div>
        </CardContent>
      </Card>

      {/* Platform Master AI Model Settings */}
      <Card className="border-purple-500/40 bg-card">
        <CardHeader>
          <div className="flex items-center gap-2">
            <Bot className="h-5 w-5 text-purple-500" />
            <div>
              <CardTitle className="text-base font-bold text-foreground">
                Platform Master AI Model Settings
              </CardTitle>
              <CardDescription className="text-xs text-muted-foreground">
                Yeh Master AI key platform ke sabhi features (Smart CRM AI Follow-up, Lead Scoring, Review Generator, Composer Drafts) me use hoti hai. End-users ko in features ke liye apna key dene ki zaroorat nahi hai (User apna key sirf WhatsApp live chat auto-reply bot ke liye dega).
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label className="text-muted-foreground">Master OpenAI API Key</Label>
              <Input
                type="password"
                placeholder="sk-proj-..."
                value={form.admin_openai_api_key}
                onChange={(e) => setForm({ ...form, admin_openai_api_key: e.target.value })}
                className="border-border bg-muted font-mono text-xs"
              />
              <p className="text-[10px] text-muted-foreground">
                Defaults to server OPENAI_API_KEY environment variable if empty.
              </p>
            </div>
            <div className="space-y-1">
              <Label className="text-muted-foreground">Master Google Gemini API Key</Label>
              <Input
                type="password"
                placeholder="AQ.Ab8..."
                value={form.admin_gemini_api_key}
                onChange={(e) => setForm({ ...form, admin_gemini_api_key: e.target.value })}
                className="border-border bg-muted font-mono text-xs"
              />
              <p className="text-[10px] text-muted-foreground">
                Defaults to server GEMINI_API_KEY environment variable if empty.
              </p>
            </div>
          </div>
          <div className="space-y-1 sm:w-1/2">
            <Label className="text-muted-foreground">Preferred Default Model</Label>
            <Input
              placeholder="gpt-4o-mini"
              value={form.admin_ai_model}
              onChange={(e) => setForm({ ...form, admin_ai_model: e.target.value })}
              className="border-border bg-muted text-xs"
            />
          </div>
        </CardContent>
      </Card>

      {/* Prepaid WhatsApp Per-Message Credit Pricing */}
      <Card className="border-border bg-card">
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2">
            <div className="flex size-8 items-center justify-center rounded-xl bg-emerald-500/10 text-emerald-500 ring-1 ring-emerald-500/20">
              <Wallet className="size-4" />
            </div>
            <div>
              <CardTitle className="text-base font-bold text-foreground">
                Prepaid WhatsApp Per-Message Credit Pricing
              </CardTitle>
              <CardDescription className="text-xs text-muted-foreground mt-0.5">
                Customers pay these per-message rates from their CRM wallet balance when sending WhatsApp messages.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-3 pt-1">
          <div className="grid gap-3 sm:grid-cols-4">
            <div className="space-y-1">
              <Label className="text-muted-foreground text-[11px] font-semibold">Marketing (₹ / msg)</Label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.wallet_rate_marketing}
                onChange={(e) => setForm({ ...form, wallet_rate_marketing: Number(e.target.value) })}
                className="border-border bg-muted font-bold text-foreground h-9 text-sm"
              />
              <span className="text-[10px] text-muted-foreground block">Meta Base ~₹0.78 + Margin</span>
            </div>

            <div className="space-y-1">
              <Label className="text-muted-foreground text-[11px] font-semibold">Utility / Orders (₹ / msg)</Label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.wallet_rate_utility}
                onChange={(e) => setForm({ ...form, wallet_rate_utility: Number(e.target.value) })}
                className="border-border bg-muted font-bold text-foreground h-9 text-sm"
              />
              <span className="text-[10px] text-muted-foreground block">Meta Base ~₹0.12 + Margin</span>
            </div>

            <div className="space-y-1">
              <Label className="text-muted-foreground text-[11px] font-semibold">Auth / OTP (₹ / msg)</Label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.wallet_rate_auth}
                onChange={(e) => setForm({ ...form, wallet_rate_auth: Number(e.target.value) })}
                className="border-border bg-muted font-bold text-foreground h-9 text-sm"
              />
              <span className="text-[10px] text-muted-foreground block">Meta Base ~₹0.12 + Margin</span>
            </div>

            <div className="space-y-1">
              <Label className="text-muted-foreground text-[11px] font-semibold">Service Chat (₹ / msg)</Label>
              <Input
                type="number"
                step="0.01"
                min="0"
                value={form.wallet_rate_service}
                onChange={(e) => setForm({ ...form, wallet_rate_service: Number(e.target.value) })}
                className="border-border bg-muted font-bold text-foreground h-9 text-sm"
              />
              <span className="text-[10px] text-muted-foreground block">24hr customer chat window</span>
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Storage Management & Auto Data Retention */}
      <Card className="border-border bg-card">
        <CardHeader>
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
            <div className="flex items-center gap-2">
              <HardDrive className="h-5 w-5 text-amber-400" />
              <div>
                <CardTitle className="text-base font-bold text-foreground">
                  Storage Management & Auto Data Retention
                </CardTitle>
                <CardDescription className="text-xs text-muted-foreground">
                  Configure how many days to keep customer voice notes, videos, PDFs, and high-volume webhook logs before auto-deleting them in the background.
                </CardDescription>
              </div>
            </div>
            <Link href="/super-admin/storage">
              <Button type="button" variant="outline" size="sm" className="border-amber-500/40 text-amber-300 hover:bg-amber-500/20 text-xs">
                Manage Storage & Cleanup <ArrowRight className="ml-1.5 h-3.5 w-3.5" />
              </Button>
            </Link>
          </div>
        </CardHeader>
        <CardContent className="space-y-2 text-xs">
          <div className="rounded-lg border border-border/80 bg-muted/40 p-3 text-[11px] text-muted-foreground flex items-center justify-between">
            <span>
              Background auto-cleanup scans <code>chat-media</code>, <code>flow-media</code>, and database execution logs every 24 hours to keep your server storage clean and prevent disk overflow.
            </span>
          </div>
        </CardContent>
      </Card>

      {/* Operational Support Settings */}
      <Card className="border-border bg-card">
        <CardHeader>
          <div className="flex items-center gap-2">
            <Mail className="h-5 w-5 text-primary" />
            <div>
              <CardTitle className="text-base font-bold text-foreground">
                Support & Contact Details
              </CardTitle>
              <CardDescription className="text-xs text-muted-foreground">
                Customer support contact channels displayed in invoices and system notices.
              </CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent className="space-y-4 text-xs">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label className="text-muted-foreground">Support Email</Label>
              <Input
                placeholder="support@aibotflow.in"
                value={form.support_email}
                onChange={(e) => setForm({ ...form, support_email: e.target.value })}
                className="border-border bg-muted"
              />
            </div>
            <div className="space-y-1">
              <Label className="text-muted-foreground">Support Phone / WhatsApp</Label>
              <Input
                placeholder="+91..."
                value={form.support_phone}
                onChange={(e) => setForm({ ...form, support_phone: e.target.value })}
                className="border-border bg-muted"
              />
            </div>
          </div>
        </CardContent>
      </Card>

      <div className="flex justify-end">
        <Button type="submit" disabled={saving} className="bg-primary text-primary-foreground">
          {saving ? (
            <>
              <Loader2 className="mr-2 h-4 w-4 animate-spin" /> Saving...
            </>
          ) : (
            <>
              <Save className="mr-2 h-4 w-4" /> Save Operational Settings
            </>
          )}
        </Button>
      </div>
    </form>
  );
}

"use client";

import { useState, useEffect } from "react";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "sonner";
import {
  Store,
  CheckCircle2,
  ExternalLink,
  RefreshCw,
  MapPin,
  Phone,
  Globe,
  Sparkles,
  ShieldCheck,
  Building2,
  Save,
  LogOut,
  Tag,
  AlertCircle,
  HelpCircle,
  Layers,
  ArrowRight,
} from "lucide-react";
import { GmbSelectProfileModal } from "./gmb-select-profile-modal";
import { cn } from "@/lib/utils";

export interface GmbLocation {
  id: string;
  location_id: string;
  location_name: string;
  address: string | null;
  phone: string | null;
  website: string | null;
  primary_category: string | null;
  is_verified?: boolean;
  metadata?: Record<string, any>;
}

interface GbpConnectProps {
  onProfileChanged?: () => void;
  onContinueNext?: () => void;
}

export function GbpConnect({ onProfileChanged, onContinueNext }: GbpConnectProps = {}) {
  const [isConnected, setIsConnected] = useState(false);
  const [connectedEmail, setConnectedEmail] = useState<string | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [isConnecting, setIsConnecting] = useState(false);
  const [googleAppConfigured, setGoogleAppConfigured] = useState(true);
  const [totalLocationsCount, setTotalLocationsCount] = useState<number>(0);
  const [allLocations, setAllLocations] = useState<GmbLocation[]>([]);
  const [selectingLocId, setSelectingLocId] = useState<string | null>(null);
  const [isSelectModalOpen, setIsSelectModalOpen] = useState(false);
  const [reconnectNotice, setReconnectNotice] = useState<string | null>(null);
  const [protectionEnabled, setProtectionEnabled] = useState(true);
  const [isTogglingProtection, setIsTogglingProtection] = useState(false);

  // Single dedicated location for this account
  const [location, setLocation] = useState<GmbLocation | null>(null);

  // Form states for editing
  const [storeName, setStoreName] = useState("");
  const [category, setCategory] = useState("");
  const [phone, setPhone] = useState("");
  const [address, setAddress] = useState("");
  const [website, setWebsite] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [isEditing, setIsEditing] = useState(false);

  const loadConfig = async () => {
    try {
      const res = await fetch("/api/gmb/config");
      const data = await res.json();

      if (data) {
        setGoogleAppConfigured(data.googleAppConfigured ?? true);
        const locs: GmbLocation[] = Array.isArray(data.locations) ? data.locations : [];
        setAllLocations(locs);
        setTotalLocationsCount(data.totalLocations || locs.length || 0);
        if (data.connected) {
          setIsConnected(true);
          setConnectedEmail(data.account?.email || "Google Connected");
        } else {
          setIsConnected(false);
          setConnectedEmail(null);
        }

        // 1 Account = 1 Single Primary Location
        const primary = data.activeLocation || (data.locations?.length === 1 ? data.locations[0] : null);
        if (primary) {
          setLocation(primary);
          setStoreName(primary.location_name || "");
          setCategory(primary.primary_category || "Local Business");
          setPhone(primary.phone || "");
          setAddress(primary.address || "");
          setWebsite(primary.website || "");
          setProtectionEnabled(primary.metadata?.profile_protection_enabled !== false);
        } else {
          setLocation(null);
        }
      }
    } catch (err: any) {
      console.error("Failed to load GMB configuration:", err);
    }
  };

  useEffect(() => {
    loadConfig();
  }, []);

  const handleConnectGoogle = async () => {
    try {
      setIsConnecting(true);
      const res = await fetch("/api/google/oauth/url");
      const data = await res.json();

      if (data.configured && data.url) {
        window.location.href = data.url;
      } else {
        toast.error(
          data.error || "Google Client ID is not configured. Please check Super Admin Settings."
        );
      }
    } catch (err: any) {
      toast.error(err.message || "Failed to initiate Google OAuth");
    } finally {
      setIsConnecting(false);
    }
  };

  const handleToggleProtection = async () => {
    if (!location?.id || isTogglingProtection) return;
    const nextVal = !protectionEnabled;
    setProtectionEnabled(nextVal);
    try {
      setIsTogglingProtection(true);
      const res = await fetch("/api/gmb/locations", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          locationId: location.id,
          profileProtectionEnabled: nextVal,
        }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        toast.success(
          nextVal
            ? "Profile Protection Activated — Your Google Business Profile is protected & optimized!"
            : "Profile Protection paused."
        );
        onProfileChanged?.();
      } else {
        setProtectionEnabled(!nextVal);
        toast.error(data.error || "Failed to update protection status");
      }
    } catch {
      setProtectionEnabled(!nextVal);
      toast.error("Network error updating protection status");
    } finally {
      setIsTogglingProtection(false);
    }
  };

  const handleSelectInlineProfile = async (loc: GmbLocation) => {
    try {
      setSelectingLocId(loc.id);
      const res = await fetch("/api/gmb/locations/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ locationId: loc.id }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        toast.success(`"${loc.location_name}" is now your active Google Business Profile!`);
        await loadConfig();
        onProfileChanged?.();
      } else {
        toast.error(data.error || "Failed to switch business profile");
      }
    } catch (err: any) {
      toast.error(err.message || "Network error selecting profile");
    } finally {
      setSelectingLocId(null);
    }
  };

  const handleDisconnect = async () => {
    if (!confirm("Are you sure you want to disconnect this Google Business Profile?")) return;
    try {
      const res = await fetch("/api/gmb/disconnect", { method: "POST" });
      if (res.ok) {
        toast.success("Disconnected Google Business Profile successfully.");
        setIsConnected(false);
        setConnectedEmail(null);
        await loadConfig();
        onProfileChanged?.();
      } else {
        toast.error("Failed to disconnect Google account");
      }
    } catch {
      toast.error("Error disconnecting account");
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!storeName.trim()) {
      toast.error("Business name cannot be empty");
      return;
    }

    try {
      setIsSaving(true);
      const res = await fetch("/api/gmb/locations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: location?.id || undefined,
          location_name: storeName.trim(),
          primary_category: category.trim(),
          phone: phone.trim(),
          address: address.trim(),
          website: website.trim(),
          is_active: true,
        }),
      });

      const data = await res.json();
      if (res.ok && data.success) {
        toast.success("Business profile saved successfully!");
        setIsEditing(false);
        await loadConfig();
        onProfileChanged?.();
      } else {
        toast.error(data.error || "Failed to save profile");
      }
    } catch (err: any) {
      toast.error(err.message || "Network error saving profile");
    } finally {
      setIsSaving(false);
    }
  };

  const handleSyncWithGoogle = async () => {
    try {
      setIsSyncing(true);
      setReconnectNotice(null);
      const res = await fetch("/api/gmb/sync", { method: "POST" });
      const data = await res.json();
      if (data.needsReconnect) {
        const msg =
          data.error ||
          "Google connection expired or missing permissions. Please click Reconnect Google.";
        setReconnectNotice(msg);
        toast.error(msg, { duration: 7000 });
      } else if (data.pendingApproval) {
        toast.info(data.message || "Google Business API access is currently limited by Google.", {
          duration: 6000,
        });
      } else if (data.success) {
        if (data.reviewsWarning) {
          toast.warning(data.message || "Profiles synced, but reviews had a warning.", {
            duration: 6000,
          });
        } else {
          toast.success(data.message || "Profile and reviews synchronized from Google!");
        }
        await loadConfig();
      } else {
        toast.error(data.error || "Failed to sync with Google");
      }
    } catch (err: any) {
      toast.error(err.message || "Network error syncing with Google");
    } finally {
      setIsSyncing(false);
    }
  };

  return (
    <div className="space-y-5 w-full">
      {/* 1 Account = 1 GMB Profile Header Card — Full-width balanced layout */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-card via-card/95 to-primary/5 border border-border/70 p-5 sm:p-6 shadow-sm space-y-5">
        {/* Top Row: Store Icon + Full-Width Business Title & Status */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-start sm:items-center gap-4 min-w-0 flex-1">
            <div className="size-13 rounded-2xl bg-primary/10 border border-primary/20 text-primary flex items-center justify-center shrink-0 shadow-inner">
              <Store className="size-6" />
            </div>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg sm:text-xl font-black tracking-tight text-foreground leading-tight">
                  {storeName || "Your Google Business Profile"}
                </h2>
                {isConnected ? (
                  <>
                    <Badge variant="outline" className="bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/30 text-[10px] font-bold gap-1 py-0.5 shrink-0">
                      <CheckCircle2 className="size-3" /> Google Account Linked
                    </Badge>
                    {location && protectionEnabled && (
                      <Badge variant="outline" className="bg-teal-500/10 text-teal-600 dark:text-teal-400 border-teal-500/30 text-[10px] font-bold gap-1 py-0.5 shrink-0">
                        <ShieldCheck className="size-3" /> Protected &amp; Optimized
                      </Badge>
                    )}
                  </>
                ) : (
                  <Badge variant="outline" className="bg-amber-500/10 text-amber-600 border-amber-500/30 text-[10px] font-bold shrink-0">
                    Setup Profile
                  </Badge>
                )}
                <Badge variant="secondary" className="text-[10px] font-semibold shrink-0">
                  1 Account = 1 Dedicated Business
                </Badge>
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed max-w-2xl">
                Your entire CRM Suite (Position Map, Magic QR Funnel, AI Review Replies, AI Posts &amp; Smart Scheduling) is synchronized with this dedicated business storefront.
              </p>
            </div>
          </div>

          {!isConnected && (
            <Button
              size="sm"
              onClick={handleConnectGoogle}
              disabled={isConnecting}
              className="text-xs font-bold h-10 px-5 rounded-xl bg-primary hover:bg-primary/90 text-white shadow-md gap-1.5 shrink-0 self-start md:self-center"
            >
              <ShieldCheck className="size-4" />
              {isConnecting ? "Connecting..." : "Connect Google Account"}
            </Button>
          )}
        </div>

        {/* Profile Protection & Smart Optimization Toggle Strip */}
        {isConnected && location && (
          <div
            className={cn(
              "flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-2xl border px-4 py-3 transition-all",
              protectionEnabled
                ? "border-emerald-500/30 bg-emerald-500/[0.06]"
                : "border-border/70 bg-muted/30"
            )}
          >
            <div className="flex items-start sm:items-center gap-3 min-w-0">
              <div
                className={cn(
                  "flex size-9 shrink-0 items-center justify-center rounded-xl border transition-colors",
                  protectionEnabled
                    ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-600 dark:text-emerald-400"
                    : "bg-muted border-border text-muted-foreground"
                )}
              >
                <ShieldCheck className="size-4.5" />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-bold text-foreground">
                    Profile Protection
                  </span>
                  <span
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-extrabold",
                      protectionEnabled
                        ? "bg-emerald-500 text-white shadow-xs"
                        : "bg-muted text-muted-foreground border border-border"
                    )}
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        protectionEnabled ? "bg-white animate-pulse" : "bg-muted-foreground/50"
                      )}
                    />
                    {protectionEnabled ? "Protected & Optimized" : "Protection Off"}
                  </span>
                </div>
                <p className="text-[11px] text-muted-foreground mt-0.5 leading-snug">
                  {protectionEnabled
                    ? "Your Google Business Profile is actively safeguarded, monitored for review activity, and kept optimization-ready."
                    : "Turn on to keep your connected Google Business Profile safeguarded and optimization-ready."}
                </p>
              </div>
            </div>

            <button
              type="button"
              role="switch"
              aria-checked={protectionEnabled}
              aria-label="Toggle Profile Protection"
              disabled={isTogglingProtection}
              onClick={handleToggleProtection}
              className={cn(
                "relative inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus:outline-none self-end sm:self-center",
                protectionEnabled ? "bg-emerald-500" : "bg-muted-foreground/30",
                isTogglingProtection && "opacity-60"
              )}
            >
              <span
                className={cn(
                  "pointer-events-none inline-block size-5 transform rounded-full bg-white shadow-md ring-0 transition-transform",
                  protectionEnabled ? "translate-x-5" : "translate-x-0"
                )}
              />
            </button>
          </div>
        )}

        {/* Bottom Action & Connection Bar (cleanly aligned left-to-right with zero wrapping squeeze) */}
        {isConnected && (
          <div className="pt-4 border-t border-border/60 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
              {connectedEmail && (
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-2 rounded-full bg-emerald-500 shrink-0" />
                  <span>Connected Email:</span>
                  <strong className="text-foreground">{connectedEmail}</strong>
                </span>
              )}
              <span className="text-[11px] text-muted-foreground/80 hidden sm:inline">
                • OAuth 2.0 Security Active
              </span>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                size="sm"
                variant="outline"
                onClick={() => setIsSelectModalOpen(true)}
                className="text-xs font-bold h-8.5 px-3 rounded-xl border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400 hover:bg-amber-500/20 gap-1.5 shadow-xs"
              >
                <Layers className="size-3.5" />
                <span>Change Business Profile</span>
                {totalLocationsCount > 1 && (
                  <Badge variant="secondary" className="ml-0.5 px-1.5 py-0 text-[10px] bg-background/80 text-foreground font-mono">
                    {totalLocationsCount}
                  </Badge>
                )}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={handleSyncWithGoogle}
                disabled={isSyncing}
                className="text-xs font-semibold h-8.5 px-3 rounded-xl border-border"
              >
                <RefreshCw className={`size-3.5 mr-1.5 ${isSyncing ? "animate-spin text-primary" : ""}`} />
                {isSyncing ? "Syncing..." : "Sync from Google"}
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={handleConnectGoogle}
                disabled={isConnecting}
                className="text-xs font-semibold h-8.5 px-3 rounded-xl border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20"
              >
                <ShieldCheck className="size-3.5 mr-1.5" />
                {isConnecting ? "Redirecting..." : "Reconnect Google"}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={handleDisconnect}
                className="text-xs font-medium text-rose-500 hover:text-rose-600 hover:bg-rose-500/10 h-8.5 px-3 rounded-xl"
              >
                <LogOut className="size-3.5 mr-1" /> Disconnect
              </Button>
            </div>
          </div>
        )}
      </div>

      {/* Reconnect Required Banner when token expired or scope missing */}
      {reconnectNotice && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 sm:p-5 rounded-3xl bg-rose-500/10 border border-rose-500/30 text-foreground animate-in fade-in">
          <div className="flex items-start sm:items-center gap-3">
            <AlertCircle className="size-5 text-rose-500 shrink-0 mt-0.5 sm:mt-0" />
            <div>
              <p className="text-xs font-bold text-rose-500">Reconnect Required to Sync Reviews & Post Live Replies</p>
              <p className="text-xs text-muted-foreground mt-0.5">{reconnectNotice}</p>
            </div>
          </div>
          <Button
            size="sm"
            onClick={handleConnectGoogle}
            disabled={isConnecting}
            className="text-xs font-bold rounded-xl h-9 px-5 bg-rose-500 hover:bg-rose-600 text-white shrink-0 shadow-sm"
          >
            <ShieldCheck className="size-3.5 mr-1.5" />
            {isConnecting ? "Redirecting..." : "Reconnect Google"}
          </Button>
        </div>
      )}

      {/* Inline Business Selector Card: Choose which Google Business Profile from this email to connect */}
      {isConnected && allLocations.length > 0 && (
        <Card className="rounded-3xl border-border/70 shadow-sm overflow-hidden">
          <CardHeader className="p-5 sm:p-6 pb-4 border-b border-border/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-gradient-to-r from-amber-500/5 via-transparent to-transparent">
            <div>
              <div className="flex items-center gap-2 mb-1">
                <Badge
                  variant="outline"
                  className="bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30 text-[10px] font-bold"
                >
                  Step 2 • Choose Business Profile
                </Badge>
                <span className="text-[11px] text-muted-foreground">
                  {allLocations.length} {allLocations.length === 1 ? "profile" : "profiles"} linked to{" "}
                  <strong className="text-foreground">{connectedEmail}</strong>
                </span>
              </div>
              <CardTitle className="text-base font-bold flex items-center gap-2 text-foreground">
                <Layers className="size-4 text-amber-500" />
                Select Which Business to Connect Here
              </CardTitle>
              <CardDescription className="text-xs mt-0.5">
                {allLocations.length > 1
                  ? "Multiple Google Business listings are linked to this Gmail account. Click any business below to connect it as your active profile."
                  : "This Google Business listing is connected to your CRM workspace."}
              </CardDescription>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={handleSyncWithGoogle}
                disabled={isSyncing}
                className="text-xs font-semibold h-8 rounded-xl"
              >
                <RefreshCw className={cn("size-3.5 mr-1.5", isSyncing && "animate-spin text-primary")} />
                {isSyncing ? "Syncing..." : "Refresh List"}
              </Button>
              {location && onContinueNext && (
                <Button
                  type="button"
                  size="sm"
                  onClick={onContinueNext}
                  className="text-xs font-bold h-8 rounded-xl bg-amber-500 hover:bg-amber-600 text-slate-950 gap-1"
                >
                  <span>Next: Position Map</span>
                  <ArrowRight className="size-3.5" />
                </Button>
              )}
            </div>
          </CardHeader>

          <CardContent className="p-5 sm:p-6">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {allLocations.map((loc) => {
                const isActive = location?.id === loc.id || loc.metadata?.is_active === true;
                const isPicking = selectingLocId === loc.id;
                return (
                  <div
                    key={loc.id}
                    onClick={() => {
                      if (!isActive && !isPicking) {
                        void handleSelectInlineProfile(loc);
                      }
                    }}
                    className={cn(
                      "relative flex flex-col justify-between gap-3 p-4 rounded-2xl border transition-all",
                      isActive
                        ? "border-emerald-500 bg-emerald-500/[0.06] ring-1 ring-emerald-500/40 shadow-xs"
                        : "border-border/80 bg-card/60 hover:border-amber-500/60 hover:bg-amber-500/[0.04] cursor-pointer"
                    )}
                  >
                    <div className="space-y-1.5">
                      <div className="flex items-start justify-between gap-2">
                        <h4 className="text-sm font-bold text-foreground leading-snug">
                          {loc.location_name}
                        </h4>
                        {isActive ? (
                          <Badge className="bg-emerald-500 text-white text-[10px] font-bold shrink-0 gap-1">
                            <CheckCircle2 className="size-3" /> Active
                          </Badge>
                        ) : (
                          <Badge variant="outline" className="text-[10px] shrink-0 text-muted-foreground">
                            Available
                          </Badge>
                        )}
                      </div>

                      {loc.address && (
                        <p className="text-[11px] text-muted-foreground flex items-start gap-1.5">
                          <MapPin className="size-3.5 text-amber-500 shrink-0 mt-0.5" />
                          <span className="line-clamp-2">{loc.address}</span>
                        </p>
                      )}

                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {loc.primary_category && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-muted/70 px-2 py-0.5 text-[10px] font-medium text-foreground">
                            <Tag className="size-2.5 text-primary" />
                            {loc.primary_category}
                          </span>
                        )}
                        {loc.phone && (
                          <span className="inline-flex items-center gap-1 rounded-md bg-muted/50 px-2 py-0.5 text-[10px] text-muted-foreground">
                            <Phone className="size-2.5" />
                            {loc.phone}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center justify-between pt-2 border-t border-border/50">
                      <span className="font-mono text-[10px] text-muted-foreground truncate max-w-[180px]">
                        {loc.location_id}
                      </span>
                      {isActive ? (
                        <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                          Connected to Workspace
                        </span>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          disabled={isPicking}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleSelectInlineProfile(loc);
                          }}
                          className="h-7 px-3 rounded-lg text-[11px] font-bold bg-amber-500 hover:bg-amber-600 text-slate-950"
                        >
                          {isPicking ? "Connecting..." : "Connect This Business"}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </CardContent>
        </Card>
      )}

      {/* Action Banner if multiple profiles connected but none selected */}
      {isConnected && !location && (
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 sm:p-5 rounded-3xl bg-amber-500/10 border border-amber-500/30 text-foreground animate-in fade-in">
          <div className="flex items-start sm:items-center gap-3">
            <AlertCircle className="size-5 text-amber-500 shrink-0 mt-0.5 sm:mt-0" />
            <div>
              <p className="text-xs font-bold text-amber-500">Action Required: Select Google Business Profile</p>
              <p className="text-xs text-muted-foreground mt-0.5">
                {totalLocationsCount > 0
                  ? `Your Google Account has ${totalLocationsCount} business profiles. Please choose which profile to sync with AiBotFlow.`
                  : "Please select which Google Business Profile should be actively connected to AiBotFlow."}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            onClick={() => setIsSelectModalOpen(true)}
            className="text-xs font-bold rounded-xl h-9 px-5 bg-amber-500 hover:bg-amber-600 text-slate-950 shrink-0 shadow-sm"
          >
            <Layers className="size-3.5 mr-1.5" /> Select Profile Now
          </Button>
        </div>
      )}

      {/* Profile Details Form & Overview */}
      <Card className="rounded-3xl border-border/70 shadow-sm overflow-hidden">
        <CardHeader className="p-6 pb-4 border-b border-border/50 flex flex-row items-center justify-between">
          <div>
            <CardTitle className="text-base font-bold flex items-center gap-2 text-foreground">
              <Building2 className="size-4 text-primary" />
              Storefront Details & Configuration
            </CardTitle>
            <CardDescription className="text-xs">
              Manage your NAP (Name, Address, Phone) information and Google Maps direct review link.
            </CardDescription>
          </div>

          <Button
            size="sm"
            variant={isEditing ? "ghost" : "outline"}
            onClick={() => setIsEditing(!isEditing)}
            className="text-xs rounded-xl h-8 font-semibold"
          >
            {isEditing ? "Cancel Editing" : "Edit Profile Details"}
          </Button>
        </CardHeader>

        <CardContent className="p-6">
          <form onSubmit={handleSaveProfile} className="space-y-5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {/* Business Name */}
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <Store className="size-3.5 text-primary" />
                  Business / Storefront Name <span className="text-rose-500">*</span>
                </Label>
                <Input
                  required
                  disabled={!isEditing}
                  value={storeName}
                  onChange={(e) => setStoreName(e.target.value)}
                  placeholder="e.g. Quick Art Photography"
                  className="text-xs h-9 rounded-xl bg-background"
                />
              </div>

              {/* Primary Category */}
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <Tag className="size-3.5 text-primary" />
                  Primary Business Category
                </Label>
                <Input
                  disabled={!isEditing}
                  value={category}
                  onChange={(e) => setCategory(e.target.value)}
                  placeholder="e.g. Photography Studio & Color Lab"
                  className="text-xs h-9 rounded-xl bg-background"
                />
              </div>

              {/* Phone */}
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <Phone className="size-3.5 text-primary" />
                  Primary Phone Number
                </Label>
                <Input
                  disabled={!isEditing}
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+91 99398 00780"
                  className="text-xs h-9 rounded-xl bg-background"
                />
              </div>

              {/* Address */}
              <div className="space-y-1.5">
                <Label className="text-xs font-semibold text-foreground flex items-center gap-1.5">
                  <MapPin className="size-3.5 text-primary" />
                  Storefront Address
                </Label>
                <Input
                  disabled={!isEditing}
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                  placeholder="e.g. Main Market, Station Road"
                  className="text-xs h-9 rounded-xl bg-background"
                />
              </div>
            </div>

            {/* Google Review Direct Link */}
            <div className="space-y-1.5 pt-2 border-t border-border/50">
              <Label className="text-xs font-semibold text-foreground flex items-center justify-between">
                <span className="flex items-center gap-1.5">
                  <Globe className="size-3.5 text-primary" />
                  Google Maps Review Link / Website URL
                </span>
                <span className="text-[10px] text-muted-foreground font-normal">
                  Used by Magic QR to redirect 5-star customers directly
                </span>
              </Label>
              <div className="flex items-center gap-2">
                <Input
                  disabled={!isEditing}
                  value={website}
                  onChange={(e) => setWebsite(e.target.value)}
                  placeholder="https://search.google.com/local/writereview?placeid=... or https://g.page/r/.../review"
                  className="text-xs font-mono h-9 rounded-xl bg-background"
                />
                {website && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => window.open(website, "_blank")}
                    className="h-9 px-3 rounded-xl shrink-0 text-xs gap-1"
                  >
                    <ExternalLink className="size-3" /> Test Link
                  </Button>
                )}
              </div>
              <p className="text-[11px] text-muted-foreground">
                How to get: Go to Google Maps or Google Business Profile ➡️ Click "Ask for reviews" ➡️ Copy the short link.
              </p>
            </div>

            {/* Save Button (when editing) */}
            {isEditing && (
              <div className="pt-2 flex justify-end gap-2 animate-in fade-in">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setIsEditing(false)}
                  className="text-xs rounded-xl"
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  disabled={isSaving}
                  size="sm"
                  className="text-xs font-bold rounded-xl bg-primary hover:bg-primary/90 text-white gap-1.5 px-5 h-9"
                >
                  <Save className="size-3.5" />
                  {isSaving ? "Saving..." : "Save Business Profile"}
                </Button>
              </div>
            )}
          </form>
        </CardContent>
      </Card>

      {/* Select Business Profile Modal */}
      <GmbSelectProfileModal
        open={isSelectModalOpen}
        onOpenChange={setIsSelectModalOpen}
        activeLocationId={location?.id}
        onProfileSelected={(newLoc) => {
          setLocation(newLoc as any);
          setStoreName(newLoc.location_name || "");
          setCategory(newLoc.primary_category || "Local Business");
          setPhone(newLoc.phone || "");
          setAddress(newLoc.address || "");
          setWebsite(newLoc.website || "");
          loadConfig();
          onProfileChanged?.();
        }}
      />
    </div>
  );
}

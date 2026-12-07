"use client";

import { useState, useEffect, useMemo, useCallback } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import {
  MapPin,
  Search,
  RefreshCw,
  Plus,
  X,
  Star,
  ExternalLink,
  KeyRound,
  Radar,
  ZoomIn,
  ZoomOut,
  CheckCircle2,
  AlertCircle,
  Clock,
  Store,
  TrendingUp,
  LocateFixed,
  Layers,
  Map as MapIcon,
  Satellite,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  buildGeoGrid,
  type PositionScanSummary,
  type GridPinResult,
  type CompetitorResult,
} from "@/lib/google/position-map";

interface BusinessInfo {
  id: string;
  location_name: string;
  address: string | null;
  primary_category: string | null;
  website: string | null;
  placeId: string | null;
  mapsUri: string | null;
  lat: number | null;
  lng: number | null;
}

// Web Mercator projection helpers for crisp Google Maps tiles
function latLngToWorldPx(lat: number, lng: number, zoom: number) {
  const scale = 256 * Math.pow(2, zoom);
  const x = ((lng + 180) / 360) * scale;
  const sinLat = Math.sin((lat * Math.PI) / 180);
  const clamped = Math.max(-0.9999, Math.min(0.9999, sinLat));
  const y =
    (0.5 - Math.log((1 + clamped) / (1 - clamped)) / (4 * Math.PI)) * scale;
  return { x, y };
}

function defaultZoomForRadius(radiusKm: number, lat: number): number {
  const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), 0.2);
  const desiredDiameterPx = 380;
  const rawZoom = Math.log2(
    (desiredDiameterPx * 156543.03392 * cosLat) /
      (2 * Math.max(1, radiusKm) * 1000)
  );
  return Math.max(7, Math.min(15, Math.floor(rawZoom + 0.15)));
}

function kmToPixels(km: number, lat: number, zoom: number): number {
  const metersPerPx =
    (156543.03392 * Math.max(Math.cos((lat * Math.PI) / 180), 0.2)) /
    Math.pow(2, zoom);
  return (km * 1000) / Math.max(metersPerPx, 0.01);
}

function computeGoogleScaleBar(lat: number, zoom: number): { label: string; widthPx: number } {
  const metersPerPx =
    (156543.03392 * Math.max(Math.cos((lat * Math.PI) / 180), 0.2)) /
    Math.pow(2, zoom);
  const targetMeters = metersPerPx * 84;
  const niceSteps = [100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000];
  let chosen = niceSteps[0];
  for (const step of niceSteps) {
    if (step <= targetMeters * 1.35) chosen = step;
  }
  const widthPx = Math.max(36, Math.min(120, Math.round(chosen / Math.max(metersPerPx, 0.01))));
  const label = chosen >= 1000 ? `${chosen / 1000} km` : `${chosen} m`;
  return { label, widthPx };
}

function pinColors(rank: number | null) {
  if (rank !== null && rank <= 3) {
    return {
      halo: "bg-[#188038]/18 border-[#188038]/40",
      badge: "bg-[#188038] text-white shadow-[0_2px_8px_rgba(24,128,56,0.45)]",
      pill: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30",
    };
  }
  if (rank !== null && rank <= 10) {
    return {
      halo: "bg-[#f9ab00]/22 border-[#f9ab00]/45",
      badge: "bg-[#ea8600] text-white shadow-[0_2px_8px_rgba(234,134,0,0.45)]",
      pill: "bg-orange-500/15 text-orange-600 dark:text-orange-400 border-orange-500/30",
    };
  }
  return {
    halo: "bg-[#d93025]/20 border-[#d93025]/40",
    badge: "bg-[#d93025] text-white shadow-[0_2px_8px_rgba(217,48,37,0.45)]",
    pill: "bg-rose-500/15 text-rose-600 dark:text-rose-400 border-rose-500/30",
  };
}

export function GmbPositionMap() {
  const [loading, setLoading] = useState(true);
  const [placesApiConfigured, setPlacesApiConfigured] = useState(false);
  const [isSuperAdmin, setIsSuperAdmin] = useState(false);
  const [business, setBusiness] = useState<BusinessInfo | null>(null);
  const [keywords, setKeywords] = useState<string[]>([]);
  const [selectedKeyword, setSelectedKeyword] = useState<string>("");
  const [newKeyword, setNewKeyword] = useState("");
  const [scansByKeyword, setScansByKeyword] = useState<
    Record<string, PositionScanSummary>
  >({});

  const [gridSize, setGridSize] = useState<3 | 5>(3);
  const [radiusKm, setRadiusKm] = useState<number>(10);
  const [isScanning, setIsScanning] = useState(false);
  const [selectedPinIndex, setSelectedPinIndex] = useState<number | null>(null);
  const [mapStyle, setMapStyle] = useState<"roadmap" | "satellite">("roadmap");
  const [zoomOffset, setZoomOffset] = useState<number>(0);
  const [panOffset, setPanOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [dragState, setDragState] = useState<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);

  // API Key Setup Panel
  const [showKeySetup, setShowKeySetup] = useState(false);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [isSavingKey, setIsSavingKey] = useState(false);

  const loadState = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetch("/api/gmb/position-map");
      const data = await res.json();
      if (res.ok) {
        setPlacesApiConfigured(!!data.placesApiConfigured);
        setIsSuperAdmin(!!data.isSuperAdmin);
        setBusiness(data.location || null);
        const kws: string[] = Array.isArray(data.keywords) ? data.keywords : [];
        setKeywords(kws);
        setScansByKeyword(data.scansByKeyword || {});
        if (kws.length > 0) {
          setSelectedKeyword((prev) => (prev && kws.includes(prev) ? prev : kws[0]));
        }
      }
    } catch (err) {
      console.error("Failed to load Position Map:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadState();
  }, [loadState]);

  const activeScan: PositionScanSummary | null = useMemo(() => {
    if (!selectedKeyword) return null;
    return scansByKeyword[selectedKeyword.toLowerCase()] || null;
  }, [scansByKeyword, selectedKeyword]);

  const selectedPin: GridPinResult | null = useMemo(() => {
    if (!activeScan || selectedPinIndex === null) return null;
    return activeScan.pins.find((p) => p.index === selectedPinIndex) || null;
  }, [activeScan, selectedPinIndex]);

  const displayedCompetitors: CompetitorResult[] = useMemo(() => {
    if (selectedPin) return selectedPin.competitors;
    if (activeScan) return activeScan.topCompetitors;
    return [];
  }, [activeScan, selectedPin]);

  const handleSaveApiKey = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiKeyInput.trim()) {
      toast.error("Please paste your Google Places API Key");
      return;
    }
    try {
      setIsSavingKey(true);
      const res = await fetch("/api/gmb/position-map", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "save_key", apiKey: apiKeyInput.trim() }),
      });
      const data = await res.json();
      if (res.ok && data.success) {
        toast.success(data.message || "Google Places API Key verified & saved!");
        setPlacesApiConfigured(true);
        setShowKeySetup(false);
        setApiKeyInput("");
        await loadState();
      } else {
        toast.error(data.error || "Failed to verify Google Places API Key", {
          duration: 7000,
        });
      }
    } catch (err: any) {
      toast.error(err.message || "Network error verifying key");
    } finally {
      setIsSavingKey(false);
    }
  };

  const persistKeywords = async (nextList: string[]) => {
    setKeywords(nextList);
    try {
      await fetch("/api/gmb/position-map", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "save_keywords", keywords: nextList }),
      });
    } catch {
      // non-fatal
    }
  };

  const handleAddKeyword = async (e: React.FormEvent) => {
    e.preventDefault();
    const kw = newKeyword.trim();
    if (!kw) return;
    if (keywords.some((k) => k.toLowerCase() === kw.toLowerCase())) {
      setSelectedKeyword(
        keywords.find((k) => k.toLowerCase() === kw.toLowerCase()) || kw
      );
      setNewKeyword("");
      return;
    }
    const next = [...keywords, kw].slice(0, 12);
    setNewKeyword("");
    setSelectedKeyword(kw);
    setSelectedPinIndex(null);
    await persistKeywords(next);
  };

  const handleRemoveKeyword = async (kw: string) => {
    const next = keywords.filter((k) => k !== kw);
    if (selectedKeyword === kw) {
      setSelectedKeyword(next[0] || "");
      setSelectedPinIndex(null);
    }
    await persistKeywords(next);
  };

  const handleRunScan = async (keywordOverride?: string) => {
    const targetKw = (keywordOverride || selectedKeyword).trim();
    if (!targetKw) {
      toast.error("Please add or select a keyword first.");
      return;
    }
    if (!placesApiConfigured) {
      if (isSuperAdmin) {
        setShowKeySetup(true);
        toast.info("Paste your Master Google Places API Key once to activate live rankings for all accounts.");
      } else {
        toast.info("Live Position Map is being activated by your platform administrator. Please try again shortly.");
      }
      return;
    }

    try {
      setIsScanning(true);
      setSelectedPinIndex(null);
      setZoomOffset(0);
      setPanOffset({ x: 0, y: 0 });
      const res = await fetch("/api/gmb/position-map", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "scan",
          keyword: targetKw,
          gridSize,
          radiusKm,
        }),
      });
      const data = await res.json();
      if (data.needsPlacesApiKey) {
        setPlacesApiConfigured(false);
        setShowKeySetup(true);
        toast.error(data.error || "Google Places API Key required.");
      } else if (res.ok && data.success && data.scan) {
        setScansByKeyword((prev) => ({
          ...prev,
          [targetKw.toLowerCase()]: data.scan,
        }));
        if (Array.isArray(data.keywords)) {
          setKeywords(data.keywords);
        }
        const avgLabel =
          data.scan.averageRank !== null
            ? `Avg Rank #${data.scan.averageRank} (${data.scan.visibilityPct}% visibility)`
            : "Not in Top 20 yet";
        toast.success(`Live scan complete for "${targetKw}" — ${avgLabel}!`);
      } else {
        toast.error(data.error || "Failed to scan Google Maps positions", {
          duration: 7000,
        });
      }
    } catch (err: any) {
      toast.error(err.message || "Network error during scan");
    } finally {
      setIsScanning(false);
    }
  };

  // Sync slider & grid selector when switching to a previously scanned keyword
  useEffect(() => {
    if (activeScan) {
      setRadiusKm(activeScan.radiusKm);
      setGridSize(activeScan.gridSize);
      setPanOffset({ x: 0, y: 0 });
      setZoomOffset(0);
    }
  }, [selectedKeyword, activeScan?.scannedAt]);

  // Interactive Tile Map Computation (supports live radius slider + drag-panning)
  const mapCenterLat = activeScan?.centerLat ?? business?.lat ?? 28.6139;
  const mapCenterLng = activeScan?.centerLng ?? business?.lng ?? 77.209;
  const baseZoom = defaultZoomForRadius(radiusKm, mapCenterLat);
  const zoom = Math.max(6, Math.min(16, baseZoom + zoomOffset));

  const mapWidth = 1280;
  const mapHeight = 680;
  const businessWorld = latLngToWorldPx(mapCenterLat, mapCenterLng, zoom);
  const viewCenterX = businessWorld.x - panOffset.x;
  const viewCenterY = businessWorld.y - panOffset.y;

  // True geographic pixel radius of the round coverage circle + Google-style scale ruler
  const circleRadiusPx = kmToPixels(radiusKm, mapCenterLat, zoom);
  const scaleBar = computeGoogleScaleBar(mapCenterLat, zoom);
  const businessScreenX = businessWorld.x - (viewCenterX - mapWidth / 2);
  const businessScreenY = businessWorld.y - (viewCenterY - mapHeight / 2);

  // Whether user slid radius/grid away from the last scanned snapshot
  const scanMatchesCurrentControls =
    !!activeScan &&
    activeScan.radiusKm === radiusKm &&
    activeScan.gridSize === gridSize;

  // Preview pin locations while user adjusts the km slider before hitting scan
  const previewPins = useMemo(() => {
    if (scanMatchesCurrentControls) return [];
    return buildGeoGrid(mapCenterLat, mapCenterLng, gridSize, radiusKm);
  }, [scanMatchesCurrentControls, mapCenterLat, mapCenterLng, gridSize, radiusKm]);

  const tiles = useMemo(() => {
    const startX = Math.floor((viewCenterX - mapWidth / 2) / 256) - 1;
    const endX = Math.floor((viewCenterX + mapWidth / 2) / 256) + 1;
    const startY = Math.floor((viewCenterY - mapHeight / 2) / 256) - 1;
    const endY = Math.floor((viewCenterY + mapHeight / 2) / 256) + 1;
    const maxTile = Math.pow(2, zoom);
    const lyrs = mapStyle === "satellite" ? "y" : "m";
    const list: Array<{
      key: string;
      url: string;
      fallbackUrl: string;
      left: number;
      top: number;
    }> = [];

    for (let tx = startX; tx <= endX; tx++) {
      for (let ty = startY; ty <= endY; ty++) {
        if (ty < 0 || ty >= maxTile) continue;
        const wrappedX = ((tx % maxTile) + maxTile) % maxTile;
        const shard = Math.abs(wrappedX + ty) % 4;
        list.push({
          key: `${mapStyle}-${zoom}-${tx}-${ty}`,
          url: `https://mt${shard}.google.com/vt/lyrs=${lyrs}&x=${wrappedX}&y=${ty}&z=${zoom}&hl=en&scale=2`,
          fallbackUrl: `https://tile.openstreetmap.org/${zoom}/${wrappedX}/${ty}.png`,
          left: tx * 256 - (viewCenterX - mapWidth / 2),
          top: ty * 256 - (viewCenterY - mapHeight / 2),
        });
      }
    }
    return list;
  }, [viewCenterX, viewCenterY, zoom, mapStyle]);

  const displayRank =
    selectedPin !== null
      ? selectedPin.rank
      : activeScan?.averageRank ?? null;
  const displayColors = pinColors(displayRank);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20 rounded-3xl border border-border/70 bg-card/60">
        <div className="flex flex-col items-center gap-2 text-muted-foreground">
          <RefreshCw className="size-6 animate-spin text-amber-500" />
          <p className="text-xs font-medium">Loading Position Map...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Super Admin ONLY: One-time Master Google Places API Key Setup (End-users NEVER see this!) */}
      {isSuperAdmin && (!placesApiConfigured || showKeySetup) && (
        <Card className="rounded-3xl border-amber-500/40 bg-gradient-to-br from-amber-500/[0.08] via-card to-card shadow-sm">
          <CardContent className="p-5 sm:p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="size-10 rounded-2xl bg-amber-500/15 border border-amber-500/30 text-amber-500 flex items-center justify-center shrink-0">
                  <KeyRound className="size-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-foreground flex flex-wrap items-center gap-2">
                    Super Admin Setup: Master Google Places API Key (All Accounts)
                    <Badge variant="outline" className="bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/30 text-[10px]">
                      Visible Only to Super Admin
                    </Badge>
                    {placesApiConfigured && (
                      <Badge className="bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30 text-[10px]">
                        Active for All Users
                      </Badge>
                    )}
                  </h3>
                  <p className="text-xs text-muted-foreground mt-0.5 leading-relaxed">
                    Set this key ONCE here (or in <strong>Super Admin → Platform Settings</strong>). Every customer account on your platform will automatically get 1-click Live Position Map without ever seeing any API key setup.
                  </p>
                </div>
              </div>
              {placesApiConfigured && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setShowKeySetup(false)}
                  className="h-8 w-8 p-0 rounded-xl"
                >
                  <X className="size-4" />
                </Button>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-2.5 text-[11px] text-muted-foreground bg-muted/40 p-3.5 rounded-2xl border border-border/60">
              <div>
                <strong className="text-foreground">1. Open Google Cloud Console</strong>
                <p className="mt-0.5">Select the same Google Cloud project you use for Google Business.</p>
              </div>
              <div>
                <strong className="text-foreground">2. Enable &quot;Places API (New)&quot;</strong>
                <p className="mt-0.5">Go to APIs &amp; Services → Library → Search &quot;Places API (New)&quot; → Enable.</p>
              </div>
              <div>
                <strong className="text-foreground">3. Create &amp; Paste API Key</strong>
                <p className="mt-0.5">Go to Credentials → Create Credentials → API Key, then paste it below.</p>
              </div>
            </div>

            <form onSubmit={handleSaveApiKey} className="flex flex-col sm:flex-row gap-2">
              <Input
                type="password"
                value={apiKeyInput}
                onChange={(e) => setApiKeyInput(e.target.value)}
                placeholder="AIzaSy... (Master Platform Key)"
                className="flex-1 h-9 rounded-xl text-xs font-mono bg-background"
              />
              <Button
                type="submit"
                disabled={isSavingKey}
                className="h-9 px-5 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-600 text-slate-950 shrink-0"
              >
                {isSavingKey ? (
                  <>
                    <RefreshCw className="size-3.5 mr-1.5 animate-spin" />
                    Verifying with Google...
                  </>
                ) : (
                  <>
                    <CheckCircle2 className="size-3.5 mr-1.5" />
                    Verify &amp; Activate for All Users
                  </>
                )}
              </Button>
            </form>
          </CardContent>
        </Card>
      )}

      {/* Clean non-technical notice for regular users only if Admin hasn't configured key yet */}
      {!isSuperAdmin && !placesApiConfigured && (
        <div className="flex items-center gap-3 p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-xs text-muted-foreground">
          <AlertCircle className="size-4 text-amber-500 shrink-0" />
          <span>
            Live Google Maps Rank Tracker is being activated by the platform administrator. Once enabled, you can check your rankings in 1 click with no extra setup.
          </span>
        </div>
      )}

      {/* Main Localo-Style 2-Column Position Map Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-[360px_1fr] gap-4 items-start">
        {/* LEFT PANEL: Keywords + Your Rank & Visibility + Competitors */}
        <div className="space-y-4 bg-card rounded-3xl border border-border/80 p-4 sm:p-5 shadow-xs">
          {/* Keywords Header + Chips */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-foreground">
                Keywords ({keywords.length})
              </span>
              {isSuperAdmin && (
                <button
                  type="button"
                  onClick={() => setShowKeySetup((s) => !s)}
                  className="text-[11px] font-semibold text-muted-foreground hover:text-primary flex items-center gap-1"
                >
                  <KeyRound className="size-3" />
                  {placesApiConfigured ? "Master Key Active" : "Admin API Setup"}
                </button>
              )}
            </div>

            <div className="flex flex-wrap gap-1.5">
              {keywords.map((kw) => {
                const isActive = kw === selectedKeyword;
                const hasScan = !!scansByKeyword[kw.toLowerCase()];
                return (
                  <div
                    key={kw}
                    className={cn(
                      "group inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-all cursor-pointer",
                      isActive
                        ? "bg-primary text-primary-foreground border-primary shadow-xs"
                        : "bg-muted/50 text-foreground/80 border-border/70 hover:bg-muted"
                    )}
                    onClick={() => {
                      setSelectedKeyword(kw);
                      setSelectedPinIndex(null);
                    }}
                  >
                    <span className="truncate max-w-[160px]">{kw}</span>
                    {hasScan && !isActive && (
                      <span className="size-1.5 rounded-full bg-emerald-500" />
                    )}
                    {keywords.length > 1 && (
                      <button
                        type="button"
                        aria-label={`Remove ${kw}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleRemoveKeyword(kw);
                        }}
                        className={cn(
                          "ml-0.5 rounded-full p-0.5 opacity-60 hover:opacity-100",
                          isActive ? "hover:bg-white/20" : "hover:bg-foreground/10"
                        )}
                      >
                        <X className="size-2.5" />
                      </button>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Add New Keyword Input */}
            <form onSubmit={handleAddKeyword} className="flex items-center gap-1.5 pt-1">
              <div className="relative flex-1">
                <Search className="size-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={newKeyword}
                  onChange={(e) => setNewKeyword(e.target.value)}
                  placeholder="Add keyword (e.g. photo studio near me)"
                  className="pl-8 h-8 text-xs rounded-xl bg-background"
                />
              </div>
              <Button
                type="submit"
                size="sm"
                variant="outline"
                className="h-8 px-2.5 rounded-xl text-xs font-semibold shrink-0"
              >
                <Plus className="size-3.5" />
              </Button>
            </form>
          </div>

          {/* Your Business Rank & Visibility Card (Localo-style) */}
          <div className="rounded-2xl border border-primary/25 bg-gradient-to-br from-primary/[0.06] via-card to-card p-4 space-y-3">
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2 mb-1">
                  <Badge
                    variant="outline"
                    className={cn("text-[10px] font-extrabold px-2 py-0.5", displayColors.pill)}
                  >
                    {displayRank !== null
                      ? `Rank #${displayRank}`
                      : activeScan
                        ? "Rank 20+"
                        : "Not Scanned"}
                  </Badge>
                  {selectedPin && (
                    <span className="text-[10px] font-semibold text-muted-foreground">
                      Pin #{selectedPin.index + 1}
                    </span>
                  )}
                </div>
                <h4 className="text-sm font-bold text-foreground truncate">
                  {business?.location_name || "Your Google Business Profile"}
                </h4>
                {business?.primary_category && (
                  <p className="text-[11px] text-muted-foreground truncate">
                    {business.primary_category}
                  </p>
                )}
              </div>
              <div className="size-10 rounded-xl bg-primary/10 border border-primary/20 flex items-center justify-center shrink-0">
                <Store className="size-5 text-primary" />
              </div>
            </div>

            {/* Business Visibility Bar */}
            <div className="space-y-1">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-semibold text-muted-foreground">
                  Business Visibility
                </span>
                <span className="font-bold text-foreground">
                  {activeScan ? `${activeScan.visibilityPct}%` : "—"}
                </span>
              </div>
              <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
                <div
                  className={cn(
                    "h-full rounded-full transition-all duration-500",
                    (activeScan?.visibilityPct ?? 0) >= 60
                      ? "bg-emerald-500"
                      : (activeScan?.visibilityPct ?? 0) >= 30
                        ? "bg-amber-500"
                        : "bg-rose-500"
                  )}
                  style={{ width: `${activeScan ? activeScan.visibilityPct : 0}%` }}
                />
              </div>
            </div>

            {/* Area Difficulty + Top 3 Share */}
            <div className="flex items-center justify-between text-[11px] pt-0.5">
              <div className="flex items-center gap-1.5">
                <span className="text-muted-foreground font-medium">Area Difficulty:</span>
                {activeScan ? (
                  <Badge
                    variant="outline"
                    className={cn(
                      "text-[10px] font-extrabold px-1.5 py-0",
                      activeScan.areaDifficulty === "LOW"
                        ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                        : activeScan.areaDifficulty === "MEDIUM"
                          ? "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400"
                          : "border-rose-500/30 bg-rose-500/10 text-rose-600 dark:text-rose-400"
                    )}
                  >
                    {activeScan.areaDifficulty}
                  </Badge>
                ) : (
                  <span className="font-semibold text-muted-foreground">—</span>
                )}
              </div>
              {activeScan && (
                <span className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                  Top 3: {activeScan.top3Count}/{activeScan.totalPins} pins
                </span>
              )}
            </div>

            {/* Primary CTA: Check Live Position */}
            <div className="flex items-center gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                disabled={isScanning || !selectedKeyword}
                onClick={() => void handleRunScan()}
                className="flex-1 h-9 rounded-xl text-xs font-bold bg-primary hover:bg-primary/90 text-primary-foreground shadow-sm"
              >
                {isScanning ? (
                  <>
                    <RefreshCw className="size-3.5 mr-1.5 animate-spin" />
                    Scanning {gridSize * gridSize} Map Pins...
                  </>
                ) : (
                  <>
                    <Radar className="size-3.5 mr-1.5" />
                    Check Live Position
                  </>
                )}
              </Button>
              {business?.mapsUri && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => window.open(business.mapsUri!, "_blank")}
                  title="Open in Google Maps"
                  className="h-9 px-2.5 rounded-xl shrink-0"
                >
                  <ExternalLink className="size-3.5" />
                </Button>
              )}
            </div>
          </div>

          {/* Competitors List */}
          <div className="space-y-2.5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold text-foreground flex items-center gap-1.5">
                <TrendingUp className="size-3.5 text-amber-500" />
                Competitors ({displayedCompetitors.length})
              </span>
              {selectedPin && (
                <button
                  type="button"
                  onClick={() => setSelectedPinIndex(null)}
                  className="text-[10px] font-bold text-primary hover:underline"
                >
                  Show All Pins Avg
                </button>
              )}
            </div>

            {displayedCompetitors.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-border/80 bg-muted/20 p-5 text-center space-y-1.5">
                <MapPin className="size-5 text-muted-foreground mx-auto opacity-60" />
                <p className="text-xs font-semibold text-foreground">
                  No scan data for &quot;{selectedKeyword || "keyword"}&quot; yet
                </p>
                <p className="text-[11px] text-muted-foreground">
                  Click <strong>Check Live Position</strong> to see real Google Maps competitors &amp; your exact rank.
                </p>
              </div>
            ) : (
              <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1 [scrollbar-width:thin]">
                {displayedCompetitors.map((comp) => {
                  const colors = pinColors(comp.rank);
                  return (
                    <div
                      key={`${comp.placeId || comp.name}-${comp.rank}`}
                      className={cn(
                        "rounded-2xl border p-3 transition-all space-y-1",
                        comp.isOwnBusiness
                          ? "border-primary/50 bg-primary/[0.08] ring-1 ring-primary/30"
                          : "border-border/70 bg-card/60 hover:bg-muted/40"
                      )}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={cn(
                              "inline-flex shrink-0 items-center justify-center rounded-md border px-1.5 py-0.5 text-[10px] font-extrabold",
                              colors.pill
                            )}
                          >
                            Rank {comp.rank}
                          </span>
                          <p className="text-xs font-bold text-foreground truncate">
                            {comp.name}
                          </p>
                        </div>
                        {comp.isOwnBusiness && (
                          <Badge className="bg-primary text-primary-foreground text-[9px] px-1.5 py-0 shrink-0">
                            YOU
                          </Badge>
                        )}
                      </div>

                      {comp.address && (
                        <p className="text-[10px] text-muted-foreground line-clamp-1">
                          {comp.address}
                        </p>
                      )}

                      <div className="flex items-center justify-between pt-0.5 text-[10px]">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-muted-foreground truncate max-w-[140px]">
                            {comp.category}
                          </span>
                          {comp.rating !== null && (
                            <span className="inline-flex items-center gap-0.5 font-bold text-amber-500 shrink-0">
                              <Star className="size-2.5 fill-amber-400 text-amber-400" />
                              {comp.rating.toFixed(1)}
                              <span className="text-muted-foreground font-normal">
                                ({comp.reviewCount})
                              </span>
                            </span>
                          )}
                        </div>
                        {comp.mapsUri && (
                          <a
                            href={comp.mapsUri}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-0.5 text-primary hover:underline font-semibold shrink-0"
                          >
                            Maps <ExternalLink className="size-2.5" />
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* RIGHT PANEL: Authentic Google Maps Style View + Interactive Radius Slider + Radar Circle + Rank Pins */}
        <div className="relative rounded-2xl border border-border/80 bg-[#e5e3df] overflow-hidden shadow-sm min-h-[620px] flex flex-col">
          {/* Floating Top Controls (Google Maps Crisp White Chrome) */}
          <div className="absolute top-3 left-3 right-3 z-20 flex flex-wrap items-center justify-between gap-2 pointer-events-none">
            {/* Pin Density + Live Kilometer Range Slider */}
            <div className="flex flex-wrap items-center gap-2 pointer-events-auto">
              <div className="flex items-center rounded-lg bg-white text-slate-700 border border-black/10 p-0.5 shadow-[0_2px_6px_rgba(0,0,0,0.22)]">
                {([3, 5] as const).map((size) => (
                  <button
                    key={size}
                    type="button"
                    onClick={() => setGridSize(size)}
                    className={cn(
                      "px-2.5 py-1 rounded-md text-[11px] font-bold transition-all cursor-pointer",
                      gridSize === size
                        ? "bg-[#1a73e8] text-white shadow-xs"
                        : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                    )}
                  >
                    {size === 3 ? "9 pins" : "25 pins"}
                  </button>
                ))}
              </div>

              {/* Smooth Kilometer Radius Slider (1 km – 100 km) */}
              <div className="flex items-center gap-2.5 rounded-lg bg-white text-slate-800 border border-black/10 px-3 py-1.5 shadow-[0_2px_6px_rgba(0,0,0,0.22)]">
                <span className="text-[11px] font-bold text-slate-600 whitespace-nowrap">
                  Radius
                </span>
                <input
                  type="range"
                  min={1}
                  max={100}
                  step={1}
                  value={radiusKm}
                  onChange={(e) => {
                    setRadiusKm(Number(e.target.value));
                    setZoomOffset(0);
                    setPanOffset({ x: 0, y: 0 });
                  }}
                  aria-label="Coverage radius in kilometers"
                  className="w-28 sm:w-36 h-1.5 accent-[#1a73e8] cursor-pointer"
                />
                <span className="inline-flex items-center justify-center min-w-[54px] rounded-md bg-[#e8f0fe] text-[#1967d2] border border-[#1a73e8]/25 px-2 py-0.5 text-[11px] font-extrabold">
                  {radiusKm} km
                </span>
                {!scanMatchesCurrentControls && (
                  <button
                    type="button"
                    disabled={isScanning || !selectedKeyword}
                    onClick={() => void handleRunScan()}
                    className="rounded-md bg-[#1a73e8] px-2.5 py-0.5 text-[11px] font-bold text-white hover:bg-[#1765cc] shadow-xs transition-all whitespace-nowrap cursor-pointer disabled:opacity-50"
                  >
                    Scan Now
                  </button>
                )}
              </div>
            </div>

            {/* Right Pill: Last Scan Timestamp + Open in Google Maps */}
            <div className="flex items-center gap-1.5 pointer-events-auto">
              {activeScan?.scannedAt && (
                <div className="hidden xl:flex items-center gap-1.5 rounded-lg bg-white text-slate-700 border border-black/10 px-2.5 py-1.5 text-[11px] font-semibold shadow-[0_2px_6px_rgba(0,0,0,0.22)]">
                  <Clock className="size-3 text-[#1a73e8]" />
                  <span>
                    {new Date(activeScan.scannedAt).toLocaleString(undefined, {
                      month: "short",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </span>
                </div>
              )}
              {business?.mapsUri && (
                <a
                  href={business.mapsUri}
                  target="_blank"
                  rel="noreferrer"
                  className="hidden sm:inline-flex items-center gap-1 rounded-lg bg-white text-[#1a73e8] hover:bg-slate-50 border border-black/10 px-2.5 py-1.5 text-[11px] font-bold shadow-[0_2px_6px_rgba(0,0,0,0.22)] transition-colors"
                >
                  <MapPin className="size-3 text-[#ea4335]" />
                  Google Maps
                  <ExternalLink className="size-2.5 opacity-75" />
                </a>
              )}
            </div>
          </div>

          {/* Interactive Draggable Google Maps Canvas */}
          <div
            className={cn(
              "relative w-full flex-1 min-h-[600px] overflow-hidden select-none touch-none",
              mapStyle === "satellite" ? "bg-[#0e1b2a]" : "bg-[#e5e3df]",
              dragState ? "cursor-grabbing" : "cursor-grab"
            )}
            onPointerDown={(e) => {
              // Ignore clicks starting on map controls or pin buttons
              if ((e.target as HTMLElement).closest("button, a, input")) return;
              e.currentTarget.setPointerCapture(e.pointerId);
              setDragState({
                startX: e.clientX,
                startY: e.clientY,
                origX: panOffset.x,
                origY: panOffset.y,
              });
            }}
            onPointerMove={(e) => {
              if (!dragState) return;
              setPanOffset({
                x: dragState.origX + (e.clientX - dragState.startX),
                y: dragState.origY + (e.clientY - dragState.startY),
              });
            }}
            onPointerUp={() => setDragState(null)}
            onPointerCancel={() => setDragState(null)}
          >
            <div
              className="absolute left-1/2 top-1/2"
              style={{
                width: `${mapWidth}px`,
                height: `${mapHeight}px`,
                transform: "translate(-50%, -50%)",
              }}
            >
              {/* Crisp Native-Color Google Maps Road & Hybrid Satellite Tiles (with OSM fallback) */}
              {tiles.map((t) => (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  key={t.key}
                  src={t.url}
                  alt=""
                  draggable={false}
                  referrerPolicy="no-referrer"
                  onError={(e) => {
                    const img = e.currentTarget;
                    if (img.dataset.fallbackApplied) return;
                    img.dataset.fallbackApplied = "1";
                    img.src = t.fallbackUrl;
                  }}
                  className="absolute max-w-none pointer-events-none"
                  style={{
                    width: "256px",
                    height: "256px",
                    left: `${t.left}px`,
                    top: `${t.top}px`,
                  }}
                />
              ))}

              {/* Authentic Google Blue Coverage Radius Circle */}
              <div
                aria-hidden="true"
                className={cn(
                  "pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-dashed transition-[width,height] duration-150",
                  mapStyle === "satellite"
                    ? "border-white/90 bg-[#4285f4]/20 shadow-[0_0_0_1px_rgba(0,0,0,0.35)]"
                    : "border-[#1a73e8]/80 bg-[#1a73e8]/[0.09] shadow-[0_0_0_1px_rgba(255,255,255,0.65)]"
                )}
                style={{
                  left: `${businessScreenX}px`,
                  top: `${businessScreenY}px`,
                  width: `${Math.max(80, circleRadiusPx * 2)}px`,
                  height: `${Math.max(80, circleRadiusPx * 2)}px`,
                }}
              >
                {/* Inner Half-Radius Reference Ring */}
                <div
                  className={cn(
                    "absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-dashed",
                    mapStyle === "satellite"
                      ? "border-white/50"
                      : "border-[#1a73e8]/40"
                  )}
                  style={{ width: "52%", height: "52%" }}
                />
                {/* Radius Pill on Top Rim of Circle */}
                <span className="absolute -top-3 left-1/2 -translate-x-1/2 rounded-full bg-white border border-[#1a73e8]/35 px-2.5 py-0.5 text-[10px] font-extrabold text-[#1967d2] shadow-[0_1px_4px_rgba(0,0,0,0.2)] whitespace-nowrap">
                  {radiusKm} km radius
                </span>
              </div>

              {/* Preview Circular Pin Markers while adjusting radius/density before rescanning */}
              {previewPins.map((pt) => {
                const ptWorld = latLngToWorldPx(pt.lat, pt.lng, zoom);
                const x = ptWorld.x - (viewCenterX - mapWidth / 2);
                const y = ptWorld.y - (viewCenterY - mapHeight / 2);

                if (pt.isCenter) {
                  return (
                    <div
                      key={`preview-${pt.index}`}
                      className="pointer-events-none absolute -translate-x-1/2 -translate-y-full z-20 flex flex-col items-center"
                      style={{ left: `${x}px`, top: `${y + 6}px` }}
                    >
                      {/* Authentic Google Maps Red Teardrop Pin */}
                      <div className="relative flex items-center justify-center">
                        <svg
                          viewBox="0 0 36 46"
                          className="w-9 h-11 drop-shadow-[0_3px_5px_rgba(0,0,0,0.38)]"
                          aria-hidden="true"
                        >
                          <path
                            d="M18 1C8.6 1 1 8.6 1 18c0 12.2 15.2 25.7 16.2 26.6a1.2 1.2 0 0 0 1.6 0C19.8 43.7 35 30.2 35 18 35 8.6 27.4 1 18 1z"
                            fill="#EA4335"
                            stroke="#B31412"
                            strokeWidth="1.5"
                          />
                          <circle cx="18" cy="17.5" r="9" fill="#FFFFFF" />
                        </svg>
                        <Store className="size-3.5 text-[#EA4335] absolute top-[10px]" />
                      </div>
                      {business?.location_name && (
                        <span className="mt-0.5 max-w-[170px] truncate rounded-md bg-white/95 px-2 py-0.5 text-[10px] font-bold text-[#c5221f] border border-black/10 shadow-[0_1px_4px_rgba(0,0,0,0.22)]">
                          {business.location_name}
                        </span>
                      )}
                    </div>
                  );
                }

                return (
                  <div
                    key={`preview-${pt.index}`}
                    className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 z-10 flex items-center justify-center size-7 rounded-full bg-white text-[#1a73e8] border-2 border-[#1a73e8] shadow-[0_2px_6px_rgba(0,0,0,0.26)] transition-all"
                    style={{ left: `${x}px`, top: `${y}px` }}
                  >
                    <span className="text-[11px] font-black">?</span>
                  </div>
                );
              })}

              {/* Live Scanned Circular Geo-Grid Rank Pins (Google Maps + Localo Style!) */}
              {scanMatchesCurrentControls &&
                activeScan?.pins.map((pin) => {
                  const ptWorld = latLngToWorldPx(pin.lat, pin.lng, zoom);
                  const x = ptWorld.x - (viewCenterX - mapWidth / 2);
                  const y = ptWorld.y - (viewCenterY - mapHeight / 2);
                  const colors = pinColors(pin.rank);
                  const isSelected = selectedPinIndex === pin.index;

                  return (
                    <button
                      key={pin.index}
                      type="button"
                      onClick={() =>
                        setSelectedPinIndex(isSelected ? null : pin.index)
                      }
                      title={`Pin #${pin.index + 1} (${pin.lat.toFixed(4)}, ${pin.lng.toFixed(4)}) — ${
                        pin.rank ? `Rank #${pin.rank}` : "Rank 20+"
                      }`}
                      className={cn(
                        "group absolute -translate-x-1/2 -translate-y-1/2 flex items-center justify-center rounded-full border transition-all duration-150 focus:outline-none cursor-pointer",
                        activeScan.gridSize === 5 ? "size-11" : "size-15",
                        colors.halo,
                        isSelected
                          ? "z-20 scale-115 ring-2 ring-[#1a73e8] shadow-xl"
                          : "z-10 hover:z-20 hover:scale-105"
                      )}
                      style={{ left: `${x}px`, top: `${y}px` }}
                    >
                      <span
                        className={cn(
                          "relative flex items-center justify-center rounded-full font-black border-2 border-white transition-transform",
                          activeScan.gridSize === 5
                            ? "size-7 text-[11px]"
                            : "size-9 text-xs",
                          colors.badge,
                          pin.isCenter && "ring-2 ring-[#1a73e8] ring-offset-1"
                        )}
                      >
                        {pin.rank !== null ? pin.rank : "20+"}

                        {/* Rank delta badge (+2 / -1) */}
                        {pin.delta !== null && pin.delta !== 0 && (
                          <span
                            className={cn(
                              "absolute -top-2 -right-2.5 rounded-full px-1 py-0.2 text-[9px] font-extrabold leading-tight shadow-sm border border-white",
                              pin.delta > 0
                                ? "bg-[#188038] text-white"
                                : "bg-[#d93025] text-white"
                            )}
                          >
                            {pin.delta > 0 ? `+${pin.delta}` : pin.delta}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
            </div>

            {/* Bottom-Left Iconic Google Maps Layer Switcher (Map | Satellite) */}
            <div className="absolute bottom-3 left-3 z-20 flex items-center rounded-lg bg-white border border-black/10 p-0.5 shadow-[0_2px_6px_rgba(0,0,0,0.24)]">
              <button
                type="button"
                onClick={() => setMapStyle("roadmap")}
                className={cn(
                  "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[11px] font-bold transition-colors cursor-pointer",
                  mapStyle === "roadmap"
                    ? "bg-[#e8f0fe] text-[#1967d2]"
                    : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                )}
              >
                <MapIcon className="size-3.5" />
                Map
              </button>
              <div className="w-px h-4 bg-slate-200 mx-0.5" />
              <button
                type="button"
                onClick={() => setMapStyle("satellite")}
                className={cn(
                  "inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[11px] font-bold transition-colors cursor-pointer",
                  mapStyle === "satellite"
                    ? "bg-[#e8f0fe] text-[#1967d2]"
                    : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
                )}
              >
                <Satellite className="size-3.5" />
                Satellite
              </button>
            </div>

            {/* Bottom-Center Scan CTA when Radius/Pin Density Changed */}
            {!scanMatchesCurrentControls && !isScanning && (
              <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20">
                <Button
                  type="button"
                  size="sm"
                  disabled={!selectedKeyword}
                  onClick={() => void handleRunScan()}
                  className="rounded-full h-9 px-5 text-xs font-bold bg-[#1a73e8] hover:bg-[#1765cc] text-white shadow-[0_3px_10px_rgba(26,115,232,0.45)] gap-1.5 cursor-pointer"
                >
                  <Radar className="size-3.5" />
                  Check {gridSize === 3 ? "9" : "25"} Positions in {radiusKm} km Circle
                </Button>
              </div>
            )}

            {/* Bottom-Right Iconic Google Maps Controls: Re-center + Vertical Zoom Stack + Scale Bar */}
            <div className="absolute bottom-3 right-3 z-20 flex flex-col items-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setPanOffset({ x: 0, y: 0 });
                  setZoomOffset(0);
                }}
                title="Re-center on your business"
                aria-label="Re-center map on business"
                className="size-8 rounded-lg bg-white text-slate-700 hover:text-[#1a73e8] hover:bg-slate-50 border border-black/10 shadow-[0_2px_6px_rgba(0,0,0,0.24)] flex items-center justify-center transition-colors cursor-pointer"
              >
                <LocateFixed className="size-4" />
              </button>

              <div className="flex flex-col rounded-lg bg-white border border-black/10 shadow-[0_2px_6px_rgba(0,0,0,0.24)] overflow-hidden">
                <button
                  type="button"
                  onClick={() => setZoomOffset((z) => Math.min(3, z + 1))}
                  aria-label="Zoom in"
                  title="Zoom in"
                  className="size-8 flex items-center justify-center text-slate-700 hover:bg-slate-100 hover:text-slate-950 transition-colors cursor-pointer"
                >
                  <ZoomIn className="size-4" />
                </button>
                <div className="h-px w-5 mx-auto bg-slate-200" />
                <button
                  type="button"
                  onClick={() => setZoomOffset((z) => Math.max(-2, z - 1))}
                  aria-label="Zoom out"
                  title="Zoom out"
                  className="size-8 flex items-center justify-center text-slate-700 hover:bg-slate-100 hover:text-slate-950 transition-colors cursor-pointer"
                >
                  <ZoomOut className="size-4" />
                </button>
              </div>

              {/* Google Maps Style Scale Ruler */}
              <div className="flex items-center gap-1.5 rounded bg-white/85 backdrop-blur-xs px-2 py-0.5 text-[10px] font-semibold text-slate-700 shadow-xs border border-black/5">
                <span>{scaleBar.label}</span>
                <span
                  className="inline-block h-1.5 border-b-2 border-x-2 border-slate-700"
                  style={{ width: `${scaleBar.widthPx}px` }}
                />
              </div>
            </div>

            {/* Scanning Overlay */}
            {isScanning && (
              <div className="absolute inset-0 z-30 bg-slate-950/35 backdrop-blur-[2px] flex items-center justify-center">
                <div className="rounded-2xl bg-white text-slate-900 border border-black/10 p-5 shadow-2xl flex flex-col items-center gap-2.5 max-w-xs text-center">
                  <Radar className="size-8 text-[#1a73e8] animate-spin" />
                  <p className="text-sm font-bold">
                    Checking Live Google Maps Positions...
                  </p>
                  <p className="text-xs text-slate-600">
                    Scanning {gridSize * gridSize} circular points across {radiusKm} km for{" "}
                    <strong className="text-slate-900">&quot;{selectedKeyword}&quot;</strong>.
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Bottom Legend Bar */}
          <div className="z-20 flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-card/95 backdrop-blur-md border-t border-border/70 text-[11px]">
            <div className="flex flex-wrap items-center gap-3">
              <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                <span className="size-2.5 rounded-full bg-[#188038]" /> 1–3 Top Pack
              </span>
              <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                <span className="size-2.5 rounded-full bg-[#ea8600]" /> 4–10 Good
              </span>
              <span className="inline-flex items-center gap-1.5 font-semibold text-foreground">
                <span className="size-2.5 rounded-full bg-[#d93025]" /> 11–20 / 20+ Low
              </span>
            </div>
            <span className="text-[10px] text-muted-foreground flex items-center gap-1">
              <Layers className="size-3" /> Drag map • Switch Map / Satellite • Slide km bar • Click any pin
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

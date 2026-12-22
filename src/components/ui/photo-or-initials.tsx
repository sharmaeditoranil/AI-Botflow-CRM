"use client";

import { useState, type ReactNode } from "react";

/**
 * Up to two initials from a name, skipping emoji and symbols so a name like
 * "Shola 🥰" gives "S" instead of a broken half-emoji. Falls back to the first
 * two digits for phone-number names.
 */
export function nameInitials(name: string | null | undefined, fallback = "?"): string {
  const words = String(name ?? "")
    .split(/\s+/)
    .map((w) => w.match(/[\p{L}\p{N}]/u)?.[0] ?? "")
    .filter(Boolean);
  if (words.length === 0) return fallback;
  const first = words[0];
  // A single word: one letter, or two digits for a bare phone number.
  if (words.length === 1) {
    if (/\p{N}/u.test(first)) return String(name).replace(/\D/g, "").slice(0, 2) || fallback;
    return first.toUpperCase();
  }
  return (first + words[1]).toUpperCase();
}

/**
 * A contact photo that falls back to `fallback` (usually initials) when the
 * picture is missing OR fails to load. WhatsApp/Instagram profile-photo links
 * expire after a while and then return 403; without this the browser shows a
 * broken-image icon with the alt text spilling out of the circle.
 */
export function PhotoOrInitials({
  src,
  alt,
  className,
  fallback,
}: {
  src?: string | null;
  alt: string;
  className?: string;
  fallback: ReactNode;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  if (!src || src === failedSrc) return <>{fallback}</>;
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt={alt}
      className={className}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailedSrc(src)}
    />
  );
}

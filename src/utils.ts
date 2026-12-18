import type { VoicePeerState } from './lobby-types.ts';

export function getRoomCodeFromUrl(href: string): string {
  try {
    const parsed = new URL(href);
    const fromQuery = parsed.searchParams.get('room')?.trim();
    if (fromQuery) return fromQuery.toUpperCase();
    const hashMatch = parsed.hash.match(/^#room=(.+)$/);
    if (hashMatch) {
      return decodeURIComponent(hashMatch[1]).trim().toUpperCase();
    }
  } catch {
    // Ignore malformed URLs.
  }
  return '';
}

export function buildInviteUrl(href: string, code: string): string {
  const parsed = new URL(href);
  parsed.search = '';
  parsed.hash = '';
  if (code.trim()) {
    parsed.searchParams.set('room', code.trim().toUpperCase());
  }
  return parsed.toString();
}

export function setRoomCodeInUrl(code: string | null): void {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  if (code && code.trim()) {
    url.searchParams.set('room', code.trim().toUpperCase());
  } else {
    url.searchParams.delete('room');
  }
  if (url.hash.startsWith('#room=')) {
    url.hash = '';
  }
  window.history.replaceState({}, '', url.toString());
}

export function getInitials(name: string): string {
  const clean = name.trim();
  if (!clean) return '?';
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
}

export function getAvatarHue(seed: string): number {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) | 0;
  }
  return Math.abs(hash) % 360;
}

export function formatVolumePercent(volume: number): string {
  return `${Math.round(volume * 100)}%`;
}

export function sortParticipantsStable(
  participants: readonly VoicePeerState[]
): VoicePeerState[] {
  return [...participants].sort((a, b) => {
    const nameA = (a.alias || a.username || a.clientId).toLowerCase();
    const nameB = (b.alias || b.username || b.clientId).toLowerCase();
    if (nameA !== nameB) return nameA.localeCompare(nameB);
    return a.clientId.localeCompare(b.clientId);
  });
}

export function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export interface TextSegment {
  type: 'text' | 'link';
  value: string;
  href?: string;
}

const URL_REGEX = /\bhttps?:\/\/[^\s<>"']+/gi;

/**
 * Splits a chat message into plain text and safe http(s) link segments,
 * stripping trailing sentence punctuation from URLs.
 */
export function parseMessageSegments(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  let lastIndex = 0;
  URL_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = URL_REGEX.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({
        type: 'text',
        value: text.slice(lastIndex, match.index),
      });
    }
    let rawUrl = match[0];
    while (/[.,!?;:)\]]$/.test(rawUrl)) {
      rawUrl = rawUrl.slice(0, -1);
    }
    if (rawUrl.length > 0) {
      segments.push({ type: 'link', value: rawUrl, href: rawUrl });
    }
    lastIndex = match.index + rawUrl.length;
  }
  if (lastIndex < text.length) {
    segments.push({ type: 'text', value: text.slice(lastIndex) });
  }
  return segments;
}

export function formatChatTime(timestampMs: number): string {
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

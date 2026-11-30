import React from 'react';
import { getCopy } from '../shared/i18n';
import type { Language, PresenceStatus } from '../shared/types';

export function normalizePresenceStatus(status?: string | null): PresenceStatus {
  if (status === 'online' || status === 'offline' || status === 'in_call' || status === 'busy') {
    return status;
  }
  return 'offline';
}

export function getPresenceDotClass(status?: string | null): string {
  const normalized = normalizePresenceStatus(status);
  if (normalized === 'online') return 'bg-emerald-500';
  if (normalized === 'busy' || normalized === 'in_call') return 'bg-amber-500';
  return 'bg-slate-400 dark:bg-slate-500';
}

export function getPresenceTextClass(status?: string | null): string {
  const normalized = normalizePresenceStatus(status);
  if (normalized === 'online') return 'text-emerald-700 dark:text-emerald-400 font-medium';
  if (normalized === 'busy' || normalized === 'in_call') {
    return 'text-amber-700 dark:text-amber-400 font-medium';
  }
  return 'text-slate-500 dark:text-slate-400';
}

export function getPresenceLabel(status: string | undefined | null, lang: Language): string {
  const normalized = normalizePresenceStatus(status);
  return getCopy(lang).presence[normalized];
}

interface PresenceAvatarDotProps {
  status?: PresenceStatus | string | null;
  lang: Language;
  size?: 'sm' | 'md';
}

export const PresenceAvatarDot: React.FC<PresenceAvatarDotProps> = ({
  status,
  lang,
  size = 'md',
}) => {
  const normalized = normalizePresenceStatus(status);
  const label = getPresenceLabel(normalized, lang);
  const sizeClass = size === 'sm' ? 'w-2.5 h-2.5' : 'w-3 h-3';

  return (
    <span
      title={label}
      aria-label={label}
      data-presence={normalized}
      className={`absolute bottom-0 end-0 ${sizeClass} rounded-full ring-2 ring-white dark:ring-slate-900 ${getPresenceDotClass(
        normalized
      )}`}
    />
  );
};

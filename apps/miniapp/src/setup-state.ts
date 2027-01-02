import { happ } from './setup-content';
import type { Platform } from './setup-content';

const setupKey = 'graphite-setup-step';

export function detectPlatform(telegram: string | undefined, userAgent: string, touchPoints: number): Platform | null {
  if (telegram === 'android' || telegram === 'ios' || telegram === 'macos') return telegram;
  if (/Android/i.test(userAgent)) return 'android';
  if (/iPad|iPhone|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && touchPoints > 1)) return 'ios';
  if (/Windows/i.test(userAgent)) return 'windows';
  if (/Macintosh|Mac OS/i.test(userAgent)) return 'macos';
  return null;
}

export function savedSetup(): { platform: Platform; step: number } | null {
  try {
    const [platform, step] = (sessionStorage.getItem(setupKey) ?? '').split('/');
    const index = Number(step);
    if ((platform === 'android' || platform === 'ios' || platform === 'macos' || platform === 'windows') &&
        Number.isInteger(index) && index >= 0 && index < happ.steps[platform].length) return { platform, step: index };
  } catch {
    // The open wizard still keeps its progress in memory when storage is disabled.
  }
  return null;
}

export function saveSetup(progress: { platform: Platform; step: number } | null) {
  try {
    if (progress) sessionStorage.setItem(setupKey, `${progress.platform}/${progress.step}`);
    else sessionStorage.removeItem(setupKey);
  } catch {
    // Telegram can restrict session storage.
  }
}

export function happImportLink(subscription: string) {
  try {
    const url = new URL(subscription);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
        /^\/api\/vpn\/sub\/[\w-]{43}$/.test(url.pathname)) {
      return happ.importPrefix + url.href;
    }
  } catch {
    return null;
  }
  return null;
}

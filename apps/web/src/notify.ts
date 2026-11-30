import { load } from './storage';

/** Browser notifications: opt-in per viewer on the Settings page. */
export const NOTIFY_KEY = 'notify';
/** Host commands that ran at least this long get a "finished" notification. */
export const LONG_RUN_MS = 30_000;

export const notificationsSupported = () => typeof window !== 'undefined' && 'Notification' in window;

export function notificationsOn(): boolean {
  return notificationsSupported() && Notification.permission === 'granted' && load(NOTIFY_KEY, false);
}

/** Shows a notification when the page is not in front; a click opens `link` (a hash route). */
export function notify(title: string, body: string, link: string, tag: string): void {
  if (!notificationsOn()) return;
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  try {
    const n = new Notification(title, { body, tag });
    n.onclick = () => {
      window.focus();
      location.hash = link;
      n.close();
    };
  } catch {
    /* some browsers only allow notifications from a service worker */
  }
}

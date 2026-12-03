import { directoryOrigin, quickSlug } from './computer-routes.js';

// The local consent names this immutable GitHub account at this directory.
export const chatOwner = Object.freeze({ id: '115530476', login: 'Suntset9' });
export const adminChatDevice = 'github-admin-chat';
export const chatActions = new Set([
  'sessions', 'session/messages', 'session/new', 'session/send', 'session/delivery',
  'session/stop', 'events/stream',
]);
export const adminScope = value => value === 'workspace' ? 'workspace' : 'chat';
// An OAuth tab has no permanent device or push subscription. Pairing/directory
// credentials belong to the local phone enrollment flow.
export function permitsAdminAction(scope, action) {
  if (adminScope(scope) === 'chat') return chatActions.has(action);
  return !['pair', 'device/restrict'].includes(action) && !action.startsWith('push/');
}
export const chatOrigin = value => typeof value === 'string' && (value === directoryOrigin || !!quickSlug(value));
export const chatPublicKey = value => typeof value === 'string' && /^B[A-Za-z0-9_-]{86}$/.test(value);

export function notificationSession(path) {
  return path.match(/^\/m\/open\/(session-[\w-]{1,100})$/)?.[1] || '';
}

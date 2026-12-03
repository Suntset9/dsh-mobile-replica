// The same chat shell has two independent authentication and storage lifecycles.
if (location.pathname === '/admin/conversation') {
  await import('./admin-conversation.js');
} else {
  await import('./app.js');
}

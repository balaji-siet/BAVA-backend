/**
 * Safely disconnects all active Socket.IO sockets belonging to a revoked/logged-out user.
 * No-ops gracefully if `io` is undefined (e.g. offline unit tests).
 */
function disconnectUserSockets(ioOrApp, userId) {
  if (!ioOrApp || !userId) return 0;
  const io = typeof ioOrApp.get === 'function' ? ioOrApp.get('io') : ioOrApp;
  if (!io || typeof io.in !== 'function') return 0;
  const room = `user:${String(userId)}`;
  try {
    const target = io.in(room);
    if (target && typeof target.disconnectSockets === 'function') {
      target.disconnectSockets(true);
      return 1;
    }
  } catch (err) {
    console.warn('[SOCKET_DISCONNECT] Failed to disconnect room:', room, err?.message || err);
  }
  return 0;
}

module.exports = { disconnectUserSockets };

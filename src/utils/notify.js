const prisma = require('../config/prisma');
const { emitToUser } = require('../sockets');
const { isBlockedBetween } = require('./blocks');
const push = require('../services/push');

/**
 * Creates a notification and pushes it to the recipient's devices along with
 * their new unread total, so the notifications tab badge updates without the
 * app having to poll.
 */
async function createNotification(data) {
  // Nobody hears from someone they blocked, or who blocked them. Checked here
  // so every kind of notification obeys it without each caller remembering.
  if (data.actorId && (await isBlockedBetween(data.actorId, data.recipientId))) {
    return null;
  }

  const notification = await prisma.notification.create({
    data,
    include: {
      actor: {
        select: { id: true, firstName: true, lastName: true, avatarUrl: true },
      },
    },
  });

  const unreadCount = await prisma.notification.count({
    where: { recipientId: data.recipientId, isRead: false },
  });

  emitToUser(data.recipientId, 'notification:new', { notification, unreadCount });

  // And on the phone itself, which is the only one of the three that reaches
  // someone who does not currently have Fitrybe open. Deliberately not
  // awaited: the notification is already stored and delivered to any open app,
  // so a slow or unreachable FCM must not hold up the request that caused it.
  push
    .sendForNotification(notification, unreadCount)
    .catch((err) => console.error(`[push] ${err.message}`));

  return notification;
}

module.exports = { createNotification };

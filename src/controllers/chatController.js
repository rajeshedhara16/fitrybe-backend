const prisma = require('../config/prisma');
const AppError = require('../utils/AppError');
const { emitToConversation, emitToUser } = require('../sockets');
const { deleteChatMedia } = require('../services/chatMedia');
const { isBlockedBetween } = require('../utils/blocks');
const push = require('../services/push');

const BLOCKED_MESSAGE = "You can't message this person.";

const SENDER_SELECT = {
  select: { id: true, firstName: true, lastName: true, avatarUrl: true },
};

// A quoted message is rendered inline, so it only needs enough to show a
// one-line preview — not the full record.
const REPLY_INCLUDE = {
  select: {
    id: true,
    text: true,
    mediaUrl: true,
    senderId: true,
    sender: SENDER_SELECT,
  },
};

/**
 * How many messages in each of an athlete's conversations they have not read:
 * anything someone else sent after they last opened the thread. Someone who has
 * never opened it counts from when they joined, so being added to a busy Trybe
 * chat does not arrive as hundreds of unread messages.
 *
 * One grouped query for every conversation at once, rather than a count per
 * thread. Returns a map of conversation id to count, holding only the threads
 * with something unread.
 */
async function unreadByConversation(userId) {
  const rows = await prisma.$queryRaw`
    SELECT m."conversationId" AS "conversationId", COUNT(*)::int AS "unread"
    FROM "Message" m
    JOIN "ConversationMember" cm
      ON cm."conversationId" = m."conversationId" AND cm."userId" = ${userId}
    WHERE m."senderId" <> ${userId}
      AND m."createdAt" > COALESCE(cm."lastReadAt", cm."joinedAt")
    GROUP BY m."conversationId"
  `;
  return new Map(rows.map((r) => [r.conversationId, Number(r.unread)]));
}

/** The figures behind the badge on the messages icon. */
async function getUnreadCount(req, res) {
  const unread = await unreadByConversation(req.userId);
  let messages = 0;
  for (const count of unread.values()) messages += count;
  res.json({ unreadConversations: unread.size, unreadMessages: messages });
}

/**
 * Tells an athlete's open apps their unread total may have changed, so the
 * badge can be re-read rather than polled for. Carries no count: each device
 * asks for its own, which keeps this one event correct for every case that
 * fires it.
 */
function signalUnreadChanged(userId, conversationId) {
  emitToUser(userId, 'chat:unread_changed', { conversationId });
}

async function listConversations(req, res) {
  const conversations = await prisma.conversation.findMany({
    where: {
      members: {
        some: { userId: req.userId },
      },
    },
    orderBy: { updatedAt: 'desc' },
    include: {
      members: {
        include: {
          user: {
            select: { id: true, firstName: true, lastName: true, avatarUrl: true },
          },
        },
      },
      trybe: {
        select: { id: true, name: true, imageUrl: true },
      },
      messages: {
        take: 1,
        orderBy: { createdAt: 'desc' },
        include: {
          sender: { select: { id: true, firstName: true, lastName: true } },
        },
      },
    },
  });

  const unread = await unreadByConversation(req.userId);

  const formatted = conversations.map((c) => {
    const lastMessage = c.messages[0] || null;
    const otherMembers = c.members.filter((m) => m.userId !== req.userId);

    // Calculate display name & avatar based on type
    let title = c.name;
    let avatarUrl = null;

    if (c.type === 'TRYBE' && c.trybe) {
      title = c.trybe.name;
      avatarUrl = c.trybe.imageUrl;
    } else if (c.type === 'DIRECT' && otherMembers.length > 0) {
      const otherUser = otherMembers[0].user;
      title = `${otherUser.firstName || ''} ${otherUser.lastName || ''}`.trim() || 'User';
      avatarUrl = otherUser.avatarUrl;
    }

    return {
      id: c.id,
      type: c.type,
      title,
      avatarUrl,
      lastMessage: lastMessage
        ? {
            id: lastMessage.id,
            text: lastMessage.text,
            senderId: lastMessage.senderId,
            senderName: `${lastMessage.sender.firstName || ''} ${lastMessage.sender.lastName || ''}`.trim(),
            createdAt: lastMessage.createdAt,
          }
        : null,
      updatedAt: c.updatedAt,
      membersCount: c.members.length,
      // The inbox already renders this; it was never sent until now.
      unreadCount: unread.get(c.id) || 0,
    };
  });

  res.json({ conversations: formatted });
}

async function getMessages(req, res) {
  const { conversationId } = req.params;
  const { cursor, limit } = req.validatedQuery;

  // Ensure user is member of conversation
  const membership = await prisma.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId: req.userId } },
  });

  if (!membership) {
    throw new AppError(403, 'You are not a member of this conversation');
  }

  const messages = await prisma.message.findMany({
    where: { conversationId },
    take: limit,
    ...(cursor && { skip: 1, cursor: { id: cursor } }),
    orderBy: { createdAt: 'desc' },
    include: {
      sender: SENDER_SELECT,
      replyTo: REPLY_INCLUDE,
    },
  });

  const nextCursor = messages.length === limit ? messages[messages.length - 1].id : null;

  res.json({ messages: messages.reverse(), nextCursor });
}

async function createConversation(req, res) {
  const { recipientId, trybeId, name, participantIds } = req.body;

  // Direct DM handling
  if (recipientId) {
    if (recipientId === req.userId) {
      throw new AppError(400, 'Cannot start a conversation with yourself');
    }

    const recipient = await prisma.user.findUnique({
      where: { id: recipientId },
      select: { id: true },
    });
    if (!recipient) {
      throw new AppError(404, 'User not found');
    }
    if (await isBlockedBetween(req.userId, recipientId)) {
      throw new AppError(403, BLOCKED_MESSAGE);
    }

    // Check if direct conversation already exists
    const existing = await prisma.conversation.findFirst({
      where: {
        type: 'DIRECT',
        AND: [
          { members: { some: { userId: req.userId } } },
          { members: { some: { userId: recipientId } } },
        ],
      },
    });

    if (existing) {
      return res.json({ conversationId: existing.id });
    }

    const conversation = await prisma.conversation.create({
      data: {
        type: 'DIRECT',
        members: {
          create: [
            { userId: req.userId },
            { userId: recipientId },
          ],
        },
      },
    });

    return res.status(201).json({ conversationId: conversation.id });
  }

  // Trybe chat handling
  if (trybeId) {
    // Opening a Trybe's chat is a member-only action; without this check a
    // stranger could create the conversation and read everything posted in it.
    const membership = await prisma.trybeMember.findUnique({
      where: { trybeId_userId: { trybeId, userId: req.userId } },
      select: { id: true },
    });
    if (!membership) {
      throw new AppError(403, 'Join this Trybe to open its chat');
    }

    const existing = await prisma.conversation.findFirst({
      where: { trybeId },
    });

    if (existing) {
      return res.json({ conversationId: existing.id });
    }

    const trybeMembers = await prisma.trybeMember.findMany({ where: { trybeId } });

    const conversation = await prisma.conversation.create({
      data: {
        type: 'TRYBE',
        trybeId,
        members: {
          create: trybeMembers.map((m) => ({ userId: m.userId })),
        },
      },
    });

    return res.status(201).json({ conversationId: conversation.id });
  }

  // Group chat handling
  const requested = Array.from(new Set(participantIds || [])).filter(
    (id) => id !== req.userId
  );

  // Drop ids that are not real accounts, so a typo or a probe cannot seed a
  // conversation with rows pointing at nothing.
  const known = await prisma.user.findMany({
    where: { id: { in: requested } },
    select: { id: true },
  });
  if (known.length !== requested.length) {
    throw new AppError(400, 'One or more participants could not be found');
  }

  const uniqueParticipants = [req.userId, ...known.map((u) => u.id)];

  const conversation = await prisma.conversation.create({
    data: {
      type: 'GROUP',
      name: name || 'Group Chat',
      members: {
        create: uniqueParticipants.map((id) => ({ userId: id })),
      },
    },
  });

  res.status(201).json({ conversationId: conversation.id });
}

async function sendMessage(req, res) {
  const { conversationId } = req.params;
  const { text, mediaUrl, replyToId } = req.body;

  const membership = await prisma.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId: req.userId } },
  });

  if (!membership) {
    throw new AppError(403, 'You are not a member of this conversation');
  }

  // In a one-to-one chat, a block on either side stops new messages. Group and
  // Trybe chats carry on; leaving is the way out of those.
  const other = await prisma.conversationMember.findFirst({
    where: { conversationId, userId: { not: req.userId }, conversation: { type: 'DIRECT' } },
    select: { userId: true },
  });
  if (other && (await isBlockedBetween(req.userId, other.userId))) {
    throw new AppError(403, BLOCKED_MESSAGE);
  }

  // A reply may only quote a message from this same conversation, or it would
  // leak text out of a thread the sender might not even belong to.
  if (replyToId) {
    const quoted = await prisma.message.findUnique({
      where: { id: replyToId },
      select: { conversationId: true },
    });
    if (!quoted || quoted.conversationId !== conversationId) {
      throw new AppError(400, 'You can only reply to a message in this chat');
    }
  }

  const message = await prisma.message.create({
    data: {
      conversationId,
      senderId: req.userId,
      text,
      mediaUrl,
      replyToId,
    },
    include: {
      sender: SENDER_SELECT,
      replyTo: REPLY_INCLUDE,
    },
  });

  // Touch conversation timestamp
  await prisma.conversation.update({
    where: { id: conversationId },
    data: { updatedAt: new Date() },
  });

  // Replying means having read everything before it.
  await prisma.conversationMember.update({
    where: { id: membership.id },
    data: { lastReadAt: message.createdAt },
  });

  // Fan the stored message out to everyone in the room. Broadcasting from
  // here — rather than letting the sender emit its own copy — means listeners
  // receive the persisted record, attachments included, and nothing reaches a
  // room that was not written to the database first.
  emitToConversation(conversationId, 'chat:message', { message });

  // And on the phones of everyone who does not have it open. Deliberately not
  // awaited, for the same reason the notification helper does not: the message
  // is stored and delivered, and a slow FCM must not hold up the send.
  pushMessage(message, conversationId, req.userId).catch((err) =>
    console.error(`[push] chat message: ${err.message}`)
  );

  // Everyone else's messages badge. Not awaited, like the push.
  prisma.conversationMember
    .findMany({
      where: { conversationId, userId: { not: req.userId } },
      select: { userId: true },
    })
    .then((members) => members.forEach((m) => signalUnreadChanged(m.userId, conversationId)))
    .catch((err) => console.error(`[chat] unread signal: ${err.message}`));

  res.status(201).json({ message });
}

/**
 * Tells the rest of the conversation about a new message.
 *
 * Unlike every other notification in the app this writes no notification row.
 * A chat already keeps its own unread state per conversation, and a hundred
 * messages would otherwise bury every like and invite in the notifications
 * tab. So the push is the whole notification, and the collapse key means a
 * burst of them replaces itself on the lock screen instead of stacking up.
 */
async function pushMessage(message, conversationId, senderId) {
  if (!push.isEnabled()) return;

  const conversation = await prisma.conversation.findUnique({
    where: { id: conversationId },
    select: {
      name: true,
      type: true,
      members: {
        where: { userId: { not: senderId } },
        select: { userId: true },
      },
    },
  });
  if (!conversation) return;

  const sender = message.sender || {};
  const senderName =
    [sender.firstName, sender.lastName].filter(Boolean).join(' ').trim() || 'Someone';

  // In a group the sender's name alone does not say where it was said.
  const title =
    conversation.type === 'DIRECT' || !conversation.name
      ? senderName
      : `${senderName} · ${conversation.name}`;

  const body = (message.text || '').trim() || 'Sent a photo.';

  await Promise.all(
    conversation.members.map(async ({ userId }) => {
      // A direct message between blocked people never gets this far, but a
      // group or Trybe chat carries on for everyone else — so the person who
      // blocked the sender still has to be left out of it.
      if (await isBlockedBetween(senderId, userId)) return;
      await push.sendToUser(userId, {
        type: 'MESSAGE',
        title,
        body,
        data: { entityId: conversationId },
        collapseKey: `chat:${conversationId}`,
        // Reply and Mark as read.
        category: push.ACTION_CATEGORIES.MESSAGE,
      });
    })
  );
}

async function markRead(req, res) {
  const { conversationId } = req.params;

  await prisma.conversationMember.updateMany({
    where: { conversationId, userId: req.userId },
    data: { lastReadAt: new Date() },
  });

  // Reading on one phone clears the badge on the others too.
  signalUnreadChanged(req.userId, conversationId);
  res.json({ read: true });
}

/**
 * Removes one of the caller's own messages for everyone in the thread. Replies
 * that quoted it survive — the schema nulls the link rather than cascading.
 */
async function deleteMessage(req, res) {
  const { conversationId, messageId } = req.params;

  // Membership first. Someone outside the thread must not be able to tell a
  // message apart from one that never existed, so they get 404 either way.
  // A member who simply is not the sender gets 403, which tells them nothing
  // they cannot already see.
  const membership = await prisma.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId: req.userId } },
    select: { id: true },
  });
  if (!membership) {
    throw new AppError(404, 'Message not found');
  }

  const message = await prisma.message.findUnique({ where: { id: messageId } });
  if (!message || message.conversationId !== conversationId) {
    throw new AppError(404, 'Message not found');
  }
  if (message.senderId !== req.userId) {
    throw new AppError(403, 'You can only delete your own messages');
  }

  await prisma.message.delete({ where: { id: messageId } });

  await deleteChatMedia([message.mediaUrl]);

  emitToConversation(conversationId, 'chat:message_deleted', {
    conversationId,
    messageId,
  });

  res.status(204).send();
}

module.exports = {
  listConversations,
  getMessages,
  createConversation,
  sendMessage,
  deleteMessage,
  markRead,
  getUnreadCount,
  unreadByConversation,
};

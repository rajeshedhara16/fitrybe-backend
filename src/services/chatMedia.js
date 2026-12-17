const prisma = require('../config/prisma');
const { keyFromUrl, publicUrlFor, deleteByUrls } = require('./storage');

/**
 * Chat photos, when the messages carrying them go.
 *
 * A message holds whatever `mediaUrl` its sender's client supplied, so the
 * column says what the sender *claims* to have attached. Deleting on that word
 * alone would let someone post a message naming another person's avatar, delete
 * it, and take the avatar with it. Two checks stand in the way: only objects
 * from the chat folder are ever removed, and never one that a remaining message
 * still shows.
 */
const CHAT_KEY = /^chat\/[\w-]+\.\w+$/;

/** Keeps each query and each delete inside the limits on parameters. */
const BATCH = 1000;

/** The photos on the messages matching [where]. Read before deleting them. */
async function chatMediaFor(where) {
  const messages = await prisma.message.findMany({
    where: { AND: [where, { mediaUrl: { not: null } }] },
    select: { mediaUrl: true },
  });
  return messages.map((m) => m.mediaUrl);
}

/**
 * Removes those photos from storage. Call once the messages are gone.
 *
 * Best effort, like all media cleanup: the messages have already been deleted,
 * so a failure here must not be reported as though they had not been.
 */
async function deleteChatMedia(urls) {
  const keys = [
    ...new Set(urls.map(keyFromUrl).filter((key) => key && CHAT_KEY.test(key))),
  ];

  for (let i = 0; i < keys.length; i += BATCH) {
    const batch = keys.slice(i, i + BATCH);
    try {
      // One object can be written two ways, so compare objects and not text.
      const remaining = await prisma.message.findMany({
        where: {
          mediaUrl: { in: batch.flatMap((key) => [publicUrlFor(key), `/uploads/${key}`]) },
        },
        select: { mediaUrl: true },
      });
      const inUse = new Set(remaining.map((m) => keyFromUrl(m.mediaUrl)));
      await deleteByUrls(batch.filter((key) => !inUse.has(key)).map(publicUrlFor));
    } catch (err) {
      console.error('Chat media cleanup failed for', batch, err);
    }
  }
}

module.exports = { chatMediaFor, deleteChatMedia };

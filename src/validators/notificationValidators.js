const { z } = require('zod');

// `z.coerce.boolean()` would turn the string "false" into true, so parse the
// literal text instead.
const looseBoolean = z
  .union([z.boolean(), z.string()])
  .transform((v) => (typeof v === 'boolean' ? v : v.trim().toLowerCase() === 'true'));

const listNotificationsQuerySchema = z.object({
  unreadOnly: looseBoolean.optional().default(false),
  cursor: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

/// A Firebase Installation ID is an opaque 22-character string, but the length
/// is not promised anywhere, so this only checks that it is plausibly one.
/// Whether it is live is something only FCM can answer, and it answers by
/// failing a send, which prunes the registration.
const deviceRegistrationSchema = z.object({
  fid: z.string().trim().min(8).max(512),
  platform: z.enum(['ANDROID', 'IOS']),
});

const removeDeviceSchema = z.object({
  fid: z.string().trim().min(8).max(512),
});

/// Every switch optional, so the app can send just the one that was flipped
/// and nothing else is disturbed. An empty body is refused rather than
/// treated as a no-op, since it almost always means a client bug.
const notificationPreferencesSchema = z
  .object({
    pushEnabled: z.boolean(),
    likes: z.boolean(),
    comments: z.boolean(),
    follows: z.boolean(),
    invites: z.boolean(),
    messages: z.boolean(),
    trybeEvents: z.boolean(),
    challenges: z.boolean(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, {
    message: 'Name at least one setting to change',
  });

module.exports = {
  listNotificationsQuerySchema,
  deviceRegistrationSchema,
  removeDeviceSchema,
  notificationPreferencesSchema,
};

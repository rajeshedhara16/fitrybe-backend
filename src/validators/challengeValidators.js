const { z } = require('zod');
const { ACTIVITY_FAMILIES } = require('../services/challengeProgress');

/** The longest a challenge can run, in days. */
const MAX_DAYS = 92;

/** A plain calendar date, "2026-12-31", read as midnight UTC. */
const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-31')
  .transform((text, ctx) => {
    const date = new Date(`${text}T00:00:00.000Z`);
    // "2026-02-31" parses as March; a date that does not read back is not one.
    if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== text) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'That date does not exist' });
      return z.NEVER;
    }
    return date;
  });

/** The phone's minutes from UTC at each midnight of the challenge, last one included. */
const dayOffsets = z.array(z.number().int().min(-720).max(840)).min(2).max(MAX_DAYS + 1);

const title = z.string().trim().min(1, 'Give the challenge a name').max(60);
const description = z.string().trim().max(500);

const createChallengeSchema = z.object({
  trybeId: z.string().uuid(),
  title,
  description: description.optional(),
  metric: z.enum(['DISTANCE', 'ACTIVE_TIME', 'WORKOUTS', 'STREAK']),
  activityType: z.enum(Object.keys(ACTIVITY_FAMILIES)).nullish(),
  target: z.number().int().min(1),
  startsOn: calendarDate,
  endsOn: calendarDate,
  dayOffsets,
});

/** The goal and dates are fixed once people can join, so they are not here. */
const updateChallengeSchema = z
  .object({ title, description })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'Nothing to change' });

const joinChallengeSchema = z.object({ dayOffsets });

const listChallengesSchema = z.object({ trybeId: z.string().uuid().optional() });

module.exports = {
  MAX_DAYS,
  createChallengeSchema,
  updateChallengeSchema,
  joinChallengeSchema,
  listChallengesSchema,
};

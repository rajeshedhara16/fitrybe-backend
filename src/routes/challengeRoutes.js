const { Router } = require('express');
const { z } = require('zod');
const challengeController = require('../controllers/challengeController');
const { requireAuth } = require('../middleware/auth');
const { validateBody, validateQuery } = require('../utils/validate');
const AppError = require('../utils/AppError');
const {
  createChallengeSchema,
  updateChallengeSchema,
  joinChallengeSchema,
  listChallengesSchema,
} = require('../validators/challengeValidators');

const router = Router();

router.use(requireAuth);

// An id that cannot be one is simply a challenge that does not exist.
router.param('challengeId', (req, res, next, id) => {
  next(z.string().uuid().safeParse(id).success ? undefined : new AppError(404, 'Challenge not found'));
});

router.get('/', validateQuery(listChallengesSchema), challengeController.listChallenges);
router.post('/', validateBody(createChallengeSchema), challengeController.createChallenge);

router.get('/:challengeId', challengeController.getChallenge);
router.patch('/:challengeId', validateBody(updateChallengeSchema), challengeController.updateChallenge);
router.delete('/:challengeId', challengeController.deleteChallenge);

router.post('/:challengeId/join', validateBody(joinChallengeSchema), challengeController.joinChallenge);
router.delete('/:challengeId/join', challengeController.leaveChallenge);
router.put(
  '/:challengeId/timezone',
  validateBody(joinChallengeSchema),
  challengeController.updateTimezone
);

module.exports = router;

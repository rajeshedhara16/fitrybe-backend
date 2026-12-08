const express = require('express');
const { requireAuth } = require('../middleware/auth');
const validate = require('../utils/validate');
const {
  listNotificationsQuerySchema,
  deviceRegistrationSchema,
  removeDeviceSchema,
  notificationPreferencesSchema,
} = require('../validators/notificationValidators');
const {
  listNotifications,
  markAsRead,
  deleteNotification,
  registerDevice,
  unregisterDevice,
  getPreferences,
  updatePreferences,
} = require('../controllers/notificationController');

const router = express.Router();

router.use(requireAuth);

router.get('/', validate({ query: listNotificationsQuerySchema }), listNotifications);

// Both before the `/:notificationId` routes below, or 'devices' and
// 'preferences' would be read as notification ids.
router.post('/devices', validate({ body: deviceRegistrationSchema }), registerDevice);
router.delete('/devices', validate({ body: removeDeviceSchema }), unregisterDevice);
router.get('/preferences', getPreferences);
router.patch(
  '/preferences',
  validate({ body: notificationPreferencesSchema }),
  updatePreferences
);

router.patch('/:notificationId/read', markAsRead);
router.delete('/:notificationId', deleteNotification);

module.exports = router;

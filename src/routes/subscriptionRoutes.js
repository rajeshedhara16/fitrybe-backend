const express = require('express');
const { requireAuth } = require('../middleware/auth');
const { getSubscriptionStatus } = require('../controllers/subscriptionController');

const router = express.Router();

router.use(requireAuth);

router.get('/status', getSubscriptionStatus);

module.exports = router;

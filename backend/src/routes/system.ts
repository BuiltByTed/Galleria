import { Router } from 'express';
import { requireAdmin } from '../auth/middleware.js';
import { csrfProtection } from '../security.js';
import { info } from '../utils/logger.js';

const router = Router();

// Both Galleria PM2 configurations use autorestart. The frontend watches
// config.json independently, so only this backend process needs to exit.
router.post('/restart', csrfProtection, requireAdmin, (req, res) => {
  const restart = req.app.get('restartBackend');
  if (typeof restart !== 'function') {
    return res.status(503).json({ success: false, error: 'Backend restart is unavailable' });
  }
  info('Backend restart requested by user', (req.user as { id: number }).id);
  res.once('finish', restart);
  res.json({ success: true, message: 'Server restart initiated' });
});

export default router;

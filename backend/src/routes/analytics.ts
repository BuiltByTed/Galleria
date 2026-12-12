/** Browser events are validated and sanitized before forwarding to OpenObserve. */
import { Router } from 'express';
import { isIP } from 'node:net';
import { analyticsEvent } from '../../../shared/analytics-event.js';
import { getCurrentConfig } from '../config.js';
import { error } from '../utils/logger.js';
import { checkRequestOrigin } from '../security.js';
import { timestampAnalyticsEvent } from '../utils/analytics-timestamp.js';
import { openObserveConnection } from '../utils/openobserve.js';

const router = Router();

router.options('/track', (_req, res) => {
  res.sendStatus(204);
});

router.post('/track', checkRequestOrigin, async (req, res): Promise<void> => {
  try {
    const connection = openObserveConnection(getCurrentConfig().analytics?.openobserve);
    if (!connection) {
      res.json({ success: true });
      return;
    }

    // checkRequestOrigin also accepts CLI requests. Tracking requires a browser origin.
    if (!req.get('Origin') && !req.get('Referer')) {
      res.status(403).json({ error: 'Unauthorized origin' });
      return;
    }

    const events = Array.isArray(req.body) ? req.body : [req.body];
    if (events.length < 1 || events.length > 20) {
      res.status(400).json({ error: 'Expected 1 to 20 events' });
      return;
    }

    // Express applies the configured proxy trust policy. Never accept event-
    // supplied IPs or pick the first arbitrary value from X-Forwarded-For.
    const ip = req.ip && isIP(req.ip) ? req.ip : req.socket.remoteAddress;
    const ingestionTime = Date.now();
    const lines: string[] = [];
    for (const input of events) {
      const event = analyticsEvent(input);
      if (!event) {
        res.status(400).json({ error: 'Invalid analytics event' });
        return;
      }
      lines.push(JSON.stringify({
        ...timestampAnalyticsEvent(event, ingestionTime),
        client_ip: ip?.replace(/^::ffff:/i, ''),
      }));
    }

    const { baseUrl, stream, headers } = connection;
    const response = await fetch(`${baseUrl}/${stream}/_multi`, {
      method: 'POST',
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      body: lines.join('\n'),
    });
    await response.body?.cancel();
    if (!response.ok) error('OpenObserve ingestion failed', response.status);
  } catch {
    error('Analytics delivery failed');
  }
  // Tracking is best-effort and does not expose upstream infrastructure details.
  res.json({ success: true });
});

export default router;

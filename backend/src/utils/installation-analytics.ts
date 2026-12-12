/** Separate from self-hosted visitor analytics. Installation reporting is opt-in. */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../config.js';
import { warn } from './logger.js';
import { writeConfig } from './write-config.js';

const INSTALL_ANALYTICS_URL = 'https://galleria.website/api/analytics/install';
type InstallationEvent = 'installation_started' | 'setup_complete';
const inFlightEvents = new Set<InstallationEvent>();
const trackingFile = path.join(DATA_DIR, '.installation-analytics.json');

function readTracking(): Partial<Record<InstallationEvent, boolean>> {
  try {
    const data = JSON.parse(fs.readFileSync(trackingFile, 'utf8'));
    return {
      installation_started: data?.installation_started === true,
      setup_complete: data?.setup_complete === true,
    };
  } catch {
    return {};
  }
}

export async function sendInstallationEvent(eventType: InstallationEvent): Promise<boolean> {
  if (process.env.GALLERIA_INSTALL_ANALYTICS !== 'true') return false;
  if (inFlightEvents.has(eventType) || readTracking()[eventType]) return false;

  inFlightEvents.add(eventType);
  try {
    const response = await fetch(INSTALL_ANALYTICS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ event_type: eventType, timestamp: new Date().toISOString() }),
    });
    await response.body?.cancel();
    if (!response.ok) {
      warn('Installation event delivery failed', response.status);
      return false;
    }

    // Re-read after awaiting the network so concurrent event types are preserved.
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tracking = { ...readTracking(), [eventType]: true };
    writeConfig(trackingFile, tracking);
    return true;
  } catch {
    warn('Installation event delivery or tracking failed');
    return false;
  } finally {
    inFlightEvents.delete(eventType);
  }
}

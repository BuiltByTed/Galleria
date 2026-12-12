#!/usr/bin/env node
/** Standalone milestone check for manual or scheduled use. */
import { loadBackend } from './lib/notifications.js';

await loadBackend();
const { checkMilestones } = await import('../backend/src/services/milestone-tracker.ts');
await checkMilestones();
console.log('[MilestoneChecker] Check complete');

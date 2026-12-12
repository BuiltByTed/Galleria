/**
 * Map visualization utility functions
 */

// VisitorLocation interface imported from canonical location
import type { VisitorLocation } from '../components/AdminPortal/Metrics/types';

/**
 * Calculate marker radius based on visit count and maximum visits
 */
export const getMarkerRadius = (visitCount: number, maxVisits: number): number => {
  if (!(maxVisits > 0) || !Number.isFinite(visitCount)) return 8;
  // Scale between 6 and 30 pixels based on visit count for more dramatic difference
  const minRadius = 6;
  const maxRadius = 30;
  const normalized = Math.max(0, Math.min(1, visitCount / maxVisits));
  return minRadius + (normalized * (maxRadius - minRadius));
};

/**
 * Calculate marker opacity based on visit count and maximum visits
 */
export const getMarkerOpacity = (visitCount: number, maxVisits: number): number => {
  if (!(maxVisits > 0) || !Number.isFinite(visitCount)) return 0.6;
  // Scale between 0.4 and 0.9
  const normalized = Math.max(0, Math.min(1, visitCount / maxVisits));
  return 0.4 + (normalized * 0.5);
};

/**
 * Format location name for popup display
 */
export const formatLocationName = (loc: VisitorLocation): string => {
  const parts = [];
  if (loc.city) parts.push(loc.city);
  if (loc.region && loc.region !== loc.city) parts.push(loc.region);
  if (loc.country) parts.push(loc.country);
  return parts.join(', ') || 'Unknown Location';
};

// Re-export for convenience
export type { VisitorLocation };


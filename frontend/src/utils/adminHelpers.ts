/**
 * Admin portal utility functions
 */

export type Tab = 'albums' | 'config' | 'metrics' | 'profile';

/**
 * Determine active tab from URL pathname
 */
export const getActiveTab = (pathname: string): Tab => {
  const section = pathname.split('/')[2]?.toLowerCase();
  if (section === 'settings') return 'config';
  if (section === 'metrics' || section === 'profile') return section;
  return 'albums';
};

/** State of this daemon's OS login session, independent of shell availability. */
export interface DesktopSessionStatus {
  state: 'available' | 'locked' | 'inactive' | 'unavailable' | 'unknown';
  session_id: string;
  session_generation: string;
  reason?: string;
  user?: { id: string; name: string };
}

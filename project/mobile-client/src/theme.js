/*
 * A small, deliberately dark palette. This screen gets looked at in a hallway
 * at night, and a white background at 2am is hostile.
 */
export const colors = {
  background: '#0F1115',
  surface: '#181B22',
  surfaceRaised: '#1F232C',
  border: '#272C38',

  text: '#E8EAF0',
  textMuted: '#8A93A6',
  textFaint: '#5C6478',

  danger: '#FF4D4F',
  dangerSoft: '#3A1517',
  warning: '#F59E0B',
  warningSoft: '#3A2A0B',
  success: '#22C55E',
  successSoft: '#12301D',
  accent: '#3B82F6',
};

export const spacing = {
  xs: 4,
  sm: 8,
  md: 16,
  lg: 24,
  xl: 32,
};

export const radius = {
  sm: 8,
  md: 12,
  lg: 18,
};

/** Colour + wording for each lock state the server can report. */
export const LOCK_STATE_PRESENTATION = {
  locked: { label: 'Locked', tone: 'success', detail: 'The door is secure.' },
  unlocked: { label: 'Unlocked', tone: 'warning', detail: 'The door is open for entry.' },
  'wrong-attempt': {
    label: 'Failed attempt',
    tone: 'warning',
    detail: 'Somebody entered the wrong credentials.',
  },
  alarm: {
    label: 'Alarm sounding',
    tone: 'danger',
    detail: 'Three failed attempts. The buzzer will not stop until you reset it.',
  },
  offline: { label: 'Unknown', tone: 'muted', detail: 'The door unit has not reported in yet.' },
};

export const EVENT_PRESENTATION = {
  'wrong-attempt': { label: 'Failed attempt', tone: 'warning' },
  lockout: { label: 'Locked out', tone: 'danger' },
  'door-forced': { label: 'Door forced', tone: 'danger' },
  test: { label: 'Test event', tone: 'muted' },
};

export function toneColor(tone) {
  switch (tone) {
    case 'danger':
      return colors.danger;
    case 'warning':
      return colors.warning;
    case 'success':
      return colors.success;
    default:
      return colors.textMuted;
  }
}

/** "just now" / "4 min ago" / a date once it is old enough to need one. */
export function formatRelativeTime(isoString) {
  if (!isoString) return 'unknown time';

  const then = Date.parse(isoString);
  if (Number.isNaN(then)) return 'unknown time';

  const seconds = Math.round((Date.now() - then) / 1000);

  if (seconds < 10) return 'just now';
  if (seconds < 60) return `${seconds} sec ago`;

  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;

  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hr ago`;

  return new Date(then).toLocaleString();
}

import { Platform } from 'react-native';
// Not 'expo-notifications' directly: importing its entry point crashes Expo Go
// on Android. See the header of ./expoNotifications.js.
import * as Notifications from './expoNotifications';

/*
 * Local notifications.
 *
 * These are raised by the app itself when its poll finds a new security event
 * - they are not push notifications. The practical consequence is that they
 * only fire while the app is running in the foreground (and, for a short and
 * OS-dependent while, just after it is backgrounded). Real push delivery is
 * the first thing to add here; the path is written up in
 * ../../../docs/MOBILE-APP.md.
 */

export const ALERT_CHANNEL_ID = 'security-alerts';

/*
 * Whether ALERT_CHANNEL_ID actually exists on this device.
 *
 * Creating it fails inside Expo Go - the native channel manager there cannot
 * resolve its own channels provider and rejects with
 * "null cannot be cast to non-null type ... NotificationsChannelsProvider".
 * That is a limitation of the Expo Go runtime, not something this app can
 * configure around, and it goes away in a development build.
 *
 * Losing the channel is survivable: expo-notifications routes a notification
 * whose channel is missing to its own fallback channel, which is registered at
 * IMPORTANCE_HIGH, so the alert still arrives as a heads-up banner. What it
 * loses is our vibration pattern, red LED and lock screen visibility. So we
 * record whether the channel is really there and stop asking for it by name if
 * it is not - naming a channel that does not exist only makes the native side
 * log an error on every single notification before falling back anyway.
 */
let alertChannelReady = false;

// Show the banner even when the app is open, because that is precisely when
// this app is being used and the alert is the whole point.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
});

/** Ask for permission and set up the Android channel. Safe to call twice. */
export async function initNotifications() {
  if (Platform.OS === 'android') {
    try {
      // Android ignores importance on the notification itself; it comes from
      // the channel, and MAX is what makes the alert appear as a heads-up
      // banner.
      await Notifications.setNotificationChannelAsync(ALERT_CHANNEL_ID, {
        name: 'Security alerts',
        importance: Notifications.AndroidImportance.MAX,
        vibrationPattern: [0, 250, 250, 250],
        lightColor: '#FF4D4F',
        sound: 'default',
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      });
      alertChannelReady = true;
    } catch (err) {
      // Deliberately not fatal - see the note on alertChannelReady above. The
      // alerts still get through, just on the generic fallback channel.
      alertChannelReady = false;
      console.warn(
        '[notifications] Could not create the "%s" channel; alerts will use the ' +
          'default channel instead. Expected in Expo Go.',
        ALERT_CHANNEL_ID,
        err,
      );
    }
  }

  const existing = await Notifications.getPermissionsAsync();

  if (existing.granted) return true;

  // Only ask if we have not been refused outright; asking again after a hard
  // denial does nothing on either platform.
  if (!existing.canAskAgain) return false;

  const requested = await Notifications.requestPermissionsAsync();
  return requested.granted;
}

const REASON_BY_TYPE = {
  'wrong-attempt': 'Failed entry attempt',
  lockout: 'Door locked after 3 failed attempts',
  'door-forced': 'Door opened without authorisation',
  test: 'Test event',
};

/** Raise the "somebody tried to get in" notification for one event. */
export async function notifySecurityEvent(event) {
  const title =
    event.type === 'lockout'
      ? 'Security alert: door locked down'
      : 'Security alert at your door';

  const heading = REASON_BY_TYPE[event.type] ?? 'Security event';
  const detail = event.reason ? ` (${event.reason})` : '';

  await Notifications.scheduleNotificationAsync({
    content: {
      title,
      body: `${heading}${detail}. Tap to see who it was.`,
      // Read back in the tap handler to open the right event.
      data: { eventId: event.id },
      sound: 'default',
      ...(Platform.OS === 'android' && alertChannelReady
        ? { channelId: ALERT_CHANNEL_ID }
        : {}),
    },
    trigger: null, // deliver now
  });
}

/**
 * Call `handler(eventId)` when a notification is tapped, including the tap
 * that launched the app from cold. Returns an unsubscribe function.
 */
export function onNotificationTapped(handler) {
  const subscription = Notifications.addNotificationResponseReceivedListener(
    (response) => {
      const eventId = response?.notification?.request?.content?.data?.eventId;
      if (eventId) handler(eventId);
    },
  );

  // If the app was launched by tapping a notification, the listener above
  // never fires for it - that response is waiting here instead.
  Notifications.getLastNotificationResponseAsync().then((response) => {
    const eventId = response?.notification?.request?.content?.data?.eventId;
    if (eventId) handler(eventId);
  });

  return () => subscription.remove();
}

export async function clearDeliveredNotifications() {
  await Notifications.dismissAllNotificationsAsync().catch(() => {});
  await Notifications.setBadgeCountAsync(0).catch(() => {});
}

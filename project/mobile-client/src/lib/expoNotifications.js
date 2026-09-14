/*
 * expo-notifications, minus the push-notification half.
 *
 * WHY THIS FILE EXISTS
 *
 * `import * as Notifications from 'expo-notifications'` crashes the app on
 * startup in Expo Go on Android with:
 *
 *   [runtime not ready]: Error: expo-notifications: Android Push notifications
 *   (remote notifications) functionality provided by expo-notifications was
 *   removed from Expo Go with the release of SDK 53.
 *
 * Nothing in this app asks for a push token. The crash comes from the package
 * itself: its entry point re-exports `setAutoServerRegistrationEnabledAsync`
 * from `DevicePushTokenAutoRegistration.fx`, and that module calls
 * `addPushTokenListener` at import time to keep a server registration in sync.
 * `addPushTokenListener` throws in Expo Go on Android, so merely importing the
 * package is enough to take the bundle down before any of our code runs.
 *
 * Local notifications - the only kind this app sends - still work fine in Expo
 * Go. So we import the individual modules we need and never touch the package
 * entry point, which keeps the push side effect out of the bundle entirely.
 *
 * These paths reach past the package's public entry point, so they are pinned
 * to expo-notifications' internal layout and could move in a future SDK. They
 * are all gathered here so there is one file to fix if that happens. Once this
 * app is running on a development build instead of Expo Go, the whole file can
 * be deleted and `notifications.js` can import 'expo-notifications' directly -
 * these are the same functions, re-exported under the same names.
 */

export { setNotificationHandler } from 'expo-notifications/build/NotificationsHandler';
export { setNotificationChannelAsync } from 'expo-notifications/build/setNotificationChannelAsync';
export {
  AndroidImportance,
  AndroidNotificationVisibility,
} from 'expo-notifications/build/NotificationChannelManager.types';
export {
  getPermissionsAsync,
  requestPermissionsAsync,
} from 'expo-notifications/build/NotificationPermissions';
export { scheduleNotificationAsync } from 'expo-notifications/build/scheduleNotificationAsync';
export {
  addNotificationResponseReceivedListener,
  getLastNotificationResponseAsync,
} from 'expo-notifications/build/NotificationsEmitter';
export { dismissAllNotificationsAsync } from 'expo-notifications/build/dismissAllNotificationsAsync';
export { setBadgeCountAsync } from 'expo-notifications/build/setBadgeCountAsync';

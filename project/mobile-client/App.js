import { useCallback, useEffect, useState } from 'react';
import { Alert, StyleSheet } from 'react-native';
import { StatusBar } from 'expo-status-bar';
// react-native's own SafeAreaView is deprecated, and never did anything on
// Android anyway; this one insets for the notch and the gesture bar on both.
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import HomeScreen from './src/screens/HomeScreen';
import EventDetailScreen from './src/screens/EventDetailScreen';
import { useSecurityMonitor } from './src/lib/useSecurityMonitor';
import {
  initNotifications,
  onNotificationTapped,
  clearDeliveredNotifications,
} from './src/lib/notifications';
import { colors } from './src/theme';

/*
 * Password-Based Door Lock System - mobile client.
 *
 * Two screens: the door's current state with its event history, and the detail
 * view showing the photo of whoever failed to get in. No navigation library -
 * the detail view is a modal, which is all a two-screen app needs.
 */
export default function App() {
  const {
    status,
    events,
    error,
    loading,
    resetting,
    refresh,
    resetAlert,
    awaitingController,
  } = useSecurityMonitor();

  const [openEventId, setOpenEventId] = useState(null);

  useEffect(() => {
    initNotifications()
      .then((granted) => {
        if (!granted) {
          Alert.alert(
            'Notifications are off',
            'Without notification permission this app can only show alerts while you have it open. Enable notifications for it in your phone settings.',
          );
        }
      })
      // Setting notifications up is best effort: the door state and the event
      // list are still worth showing if it fails, so log and carry on rather
      // than leaving an unhandled rejection behind.
      .catch((err) => {
        console.warn('[notifications] Setup failed; alerts are disabled.', err);
      });
  }, []);

  // Tapping the notification opens that event, whether the app was already
  // running or was launched by the tap.
  useEffect(() => onNotificationTapped(setOpenEventId), []);

  const handleReset = useCallback(async () => {
    const result = await resetAlert();

    if (result.ok) {
      await clearDeliveredNotifications();
      setOpenEventId(null);
    } else {
      Alert.alert('Could not reset', result.error?.message ?? 'Unknown error.');
    }
  }, [resetAlert]);

  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.root}>
        <StatusBar style="light" />

        <HomeScreen
          status={status}
          events={events}
          error={error}
          loading={loading}
          resetting={resetting}
          awaitingController={awaitingController}
          onRefresh={refresh}
          onReset={handleReset}
          onOpenEvent={setOpenEventId}
        />

        <EventDetailScreen
          eventId={openEventId}
          visible={openEventId !== null}
          onClose={() => setOpenEventId(null)}
          onReset={handleReset}
          resetting={resetting}
        />
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: colors.background },
});

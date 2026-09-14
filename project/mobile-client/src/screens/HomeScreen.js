import { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  colors,
  spacing,
  radius,
  toneColor,
  formatRelativeTime,
  LOCK_STATE_PRESENTATION,
  EVENT_PRESENTATION,
} from '../theme';

function StatusPill({ online }) {
  return (
    <View style={[styles.pill, { backgroundColor: online ? colors.successSoft : colors.dangerSoft }]}>
      <View
        style={[styles.pillDot, { backgroundColor: online ? colors.success : colors.danger }]}
      />
      <Text style={[styles.pillText, { color: online ? colors.success : colors.danger }]}>
        {online ? 'Door unit online' : 'Door unit offline'}
      </Text>
    </View>
  );
}

function LockCard({ lock }) {
  const presentation =
    LOCK_STATE_PRESENTATION[lock?.state] ?? LOCK_STATE_PRESENTATION.offline;
  const tint = toneColor(presentation.tone);

  return (
    <View style={[styles.card, { borderColor: tint }]}>
      <Text style={styles.cardLabel}>FRONT DOOR</Text>
      <Text style={[styles.cardValue, { color: tint }]}>{presentation.label}</Text>
      <Text style={styles.cardDetail}>{presentation.detail}</Text>

      <View style={styles.cardFooter}>
        <Text style={styles.cardFooterItem}>
          Door {lock?.doorClosed === null || lock?.doorClosed === undefined
            ? 'unknown'
            : lock.doorClosed
              ? 'closed'
              : 'open'}
        </Text>
        <Text style={styles.cardFooterItem}>
          {lock?.failedAttempts ?? 0} failed attempt
          {(lock?.failedAttempts ?? 0) === 1 ? '' : 's'}
        </Text>
        <Text style={styles.cardFooterItem}>
          Seen {formatRelativeTime(lock?.lastSeenAt)}
        </Text>
      </View>
    </View>
  );
}

function AlertBanner({ event, onView, onReset, resetting, awaitingController }) {
  return (
    <View style={styles.alert}>
      <Text style={styles.alertTitle}>Somebody attempted and failed</Text>
      <Text style={styles.alertBody}>
        {event?.reason ? `${event.reason}. ` : ''}
        {formatRelativeTime(event?.createdAt)}
        {event?.imagePending ? ' — the camera is still uploading the photo.' : ''}
      </Text>

      <View style={styles.alertActions}>
        <Pressable
          onPress={onView}
          disabled={!event}
          style={({ pressed }) => [
            styles.button,
            styles.buttonGhost,
            pressed && styles.buttonPressed,
          ]}
        >
          <Text style={styles.buttonGhostText}>See who it was</Text>
        </Pressable>

        <Pressable
          onPress={onReset}
          disabled={resetting}
          style={({ pressed }) => [
            styles.button,
            styles.buttonDanger,
            pressed && styles.buttonPressed,
            resetting && styles.buttonDisabled,
          ]}
        >
          {resetting ? (
            <ActivityIndicator color="#fff" size="small" />
          ) : (
            <Text style={styles.buttonDangerText}>Reset alert</Text>
          )}
        </Pressable>
      </View>

      {awaitingController ? (
        <Text style={styles.alertPending}>
          Waiting for the door unit to confirm it has silenced the buzzer…
        </Text>
      ) : null}
    </View>
  );
}

function EventRow({ event, onPress }) {
  const presentation = EVENT_PRESENTATION[event.type] ?? EVENT_PRESENTATION.test;
  const tint = toneColor(presentation.tone);

  return (
    <Pressable
      onPress={() => onPress(event)}
      style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
    >
      <View style={[styles.rowStripe, { backgroundColor: tint }]} />

      <View style={styles.rowBody}>
        <View style={styles.rowHeader}>
          <Text style={[styles.rowTitle, { color: tint }]}>{presentation.label}</Text>
          <Text style={styles.rowTime}>{formatRelativeTime(event.createdAt)}</Text>
        </View>

        <Text style={styles.rowReason}>{event.reason || 'No reason recorded'}</Text>

        <Text style={styles.rowMeta}>
          {event.imageFile
            ? 'Photo captured · tap to view'
            : event.imagePending
              ? 'Waiting for the camera…'
              : 'No photo'}
          {event.resolvedAt ? ' · resolved' : ''}
        </Text>
      </View>
    </Pressable>
  );
}

export default function HomeScreen({
  status,
  events,
  error,
  loading,
  resetting,
  awaitingController,
  onRefresh,
  onReset,
  onOpenEvent,
}) {
  const alertActive = status?.security?.alertActive === true;

  // Owned here rather than in the monitor hook: it is a property of this
  // gesture, not of the polling loop, which is also fetching in the background.
  const [refreshing, setRefreshing] = useState(false);

  const handleRefresh = async () => {
    setRefreshing(true);
    try {
      await onRefresh();
    } finally {
      setRefreshing(false);
    }
  };

  const activeEvent = useMemo(() => {
    const id = status?.security?.activeEventId;
    return events.find((event) => event.id === id) ?? status?.latestEvent ?? events[0] ?? null;
  }, [status, events]);

  if (loading && !status) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator color={colors.accent} size="large" />
        <Text style={styles.loadingText}>Contacting the server…</Text>
      </View>
    );
  }

  return (
    <FlatList
      style={styles.list}
      contentContainerStyle={styles.listContent}
      data={events}
      keyExtractor={(event) => event.id}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={handleRefresh}
          tintColor={colors.textMuted}
        />
      }
      ListHeaderComponent={
        <View>
          <View style={styles.header}>
            <Text style={styles.title}>Door Lock</Text>
            <StatusPill online={status?.lock?.online === true} />
          </View>

          {error ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{error.message}</Text>
            </View>
          ) : null}

          <LockCard lock={status?.lock} />

          {alertActive || awaitingController ? (
            <AlertBanner
              event={activeEvent}
              onView={() => activeEvent && onOpenEvent(activeEvent.id)}
              onReset={onReset}
              resetting={resetting}
              awaitingController={awaitingController}
            />
          ) : null}

          <Text style={styles.sectionTitle}>
            RECENT EVENTS{events.length > 0 ? ` (${events.length})` : ''}
          </Text>
        </View>
      }
      renderItem={({ item }) => <EventRow event={item} onPress={(e) => onOpenEvent(e.id)} />}
      ListEmptyComponent={
        <View style={styles.empty}>
          <Text style={styles.emptyText}>
            No security events recorded. Nobody has failed to get in.
          </Text>
        </View>
      }
    />
  );
}

const styles = StyleSheet.create({
  list: { flex: 1, backgroundColor: colors.background },
  listContent: { padding: spacing.md, paddingBottom: spacing.xl },

  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.background,
    gap: spacing.md,
  },
  loadingText: { color: colors.textMuted, fontSize: 15 },

  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.md,
  },
  title: { color: colors.text, fontSize: 28, fontWeight: '700', letterSpacing: -0.5 },

  pill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing.xs,
    paddingHorizontal: spacing.sm + 2,
    paddingVertical: 6,
    borderRadius: 999,
  },
  pillDot: { width: 7, height: 7, borderRadius: 4 },
  pillText: { fontSize: 12, fontWeight: '600' },

  card: {
    backgroundColor: colors.surface,
    borderRadius: radius.lg,
    borderWidth: 1,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  cardLabel: {
    color: colors.textFaint,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.2,
    marginBottom: spacing.xs,
  },
  cardValue: { fontSize: 30, fontWeight: '700', letterSpacing: -0.5 },
  cardDetail: { color: colors.textMuted, fontSize: 14, marginTop: spacing.xs, lineHeight: 20 },
  cardFooter: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: spacing.md,
    marginTop: spacing.md,
    paddingTop: spacing.sm + 4,
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  cardFooterItem: { color: colors.textFaint, fontSize: 12 },

  alert: {
    backgroundColor: colors.dangerSoft,
    borderColor: colors.danger,
    borderWidth: 1,
    borderRadius: radius.lg,
    padding: spacing.md,
    marginBottom: spacing.md,
  },
  alertTitle: { color: colors.danger, fontSize: 17, fontWeight: '700' },
  alertBody: { color: colors.text, fontSize: 14, marginTop: spacing.xs, lineHeight: 20 },
  alertActions: { flexDirection: 'row', gap: spacing.sm, marginTop: spacing.md },
  alertPending: { color: colors.textMuted, fontSize: 12, marginTop: spacing.sm, fontStyle: 'italic' },

  button: {
    flex: 1,
    paddingVertical: 12,
    borderRadius: radius.md,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
  },
  buttonPressed: { opacity: 0.75 },
  buttonDisabled: { opacity: 0.6 },
  buttonDanger: { backgroundColor: colors.danger },
  buttonDangerText: { color: '#fff', fontWeight: '700', fontSize: 15 },
  buttonGhost: { backgroundColor: 'transparent', borderWidth: 1, borderColor: colors.danger },
  buttonGhostText: { color: colors.danger, fontWeight: '600', fontSize: 15 },

  sectionTitle: {
    color: colors.textFaint,
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.2,
    marginTop: spacing.sm,
    marginBottom: spacing.sm,
  },

  row: {
    flexDirection: 'row',
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    marginBottom: spacing.sm,
    overflow: 'hidden',
  },
  rowPressed: { backgroundColor: colors.surfaceRaised },
  rowStripe: { width: 4 },
  rowBody: { flex: 1, padding: spacing.md - 2 },
  rowHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  rowTitle: { fontSize: 15, fontWeight: '700' },
  rowTime: { color: colors.textFaint, fontSize: 12 },
  rowReason: { color: colors.text, fontSize: 14, marginTop: 2 },
  rowMeta: { color: colors.textFaint, fontSize: 12, marginTop: spacing.xs },

  errorBox: {
    backgroundColor: colors.warningSoft,
    borderColor: colors.warning,
    borderWidth: 1,
    borderRadius: radius.md,
    padding: spacing.sm + 4,
    marginBottom: spacing.md,
  },
  errorText: { color: colors.warning, fontSize: 13, lineHeight: 19 },

  empty: { padding: spacing.lg, alignItems: 'center' },
  emptyText: { color: colors.textFaint, fontSize: 14, textAlign: 'center', lineHeight: 20 },
});

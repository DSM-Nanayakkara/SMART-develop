import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { acknowledgeEvent, fetchEvent, imageSource } from '../lib/api';
import { IMAGE_RETRY_INTERVAL_MS, IMAGE_WAIT_TIMEOUT_MS } from '../config';
import {
  colors,
  spacing,
  radius,
  toneColor,
  formatRelativeTime,
  EVENT_PRESENTATION,
} from '../theme';

/*
 * The screen you land on from the notification: the photo of whoever was at
 * the door, and what the lock thought was happening at the time.
 *
 * The capture arrives a second or two after the event itself (the controller
 * reports the failure first, then the camera takes and uploads the picture),
 * so opening this straight from a notification usually means waiting briefly
 * on an image that does not exist yet. Rather than showing a broken image, we
 * re-fetch the event until the upload lands or we give up.
 */
export default function EventDetailScreen({ eventId, visible, onClose, onReset, resetting }) {
  const [event, setEvent] = useState(null);
  const [error, setError] = useState(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [gaveUpWaiting, setGaveUpWaiting] = useState(false);

  useEffect(() => {
    if (!visible || !eventId) return undefined;

    let cancelled = false;
    let timer = null;
    const startedAt = Date.now();

    setEvent(null);
    setError(null);
    setImageFailed(false);
    setGaveUpWaiting(false);

    const load = async () => {
      try {
        const payload = await fetchEvent(eventId);
        if (cancelled) return;

        setEvent(payload.event);
        setError(null);

        if (payload.event?.imagePending) {
          if (Date.now() - startedAt > IMAGE_WAIT_TIMEOUT_MS) {
            setGaveUpWaiting(true);
            return;
          }
          timer = setTimeout(load, IMAGE_RETRY_INTERVAL_MS);
        }
      } catch (err) {
        if (!cancelled) setError(err);
      }
    };

    load();

    // Mark it seen as soon as it is opened; failing to do so is not worth
    // showing an error over.
    acknowledgeEvent(eventId).catch(() => {});

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [eventId, visible]);

  const presentation = EVENT_PRESENTATION[event?.type] ?? EVENT_PRESENTATION.test;
  const tint = toneColor(presentation.tone);

  const waitingForImage = event?.imagePending && !gaveUpWaiting;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onClose} statusBarTranslucent>
      <View style={styles.container}>
        <View style={styles.topBar}>
          <Text style={styles.topTitle}>Attempt details</Text>
          <Pressable
            onPress={onClose}
            hitSlop={12}
            style={({ pressed }) => [styles.close, pressed && { opacity: 0.6 }]}
          >
            <Text style={styles.closeText}>Close</Text>
          </Pressable>
        </View>

        <ScrollView contentContainerStyle={styles.content}>
          {error ? (
            <View style={styles.errorBox}>
              <Text style={styles.errorText}>{error.message}</Text>
            </View>
          ) : null}

          {!event && !error ? (
            <View style={styles.imagePlaceholder}>
              <ActivityIndicator color={colors.accent} />
            </View>
          ) : null}

          {event ? (
            <>
              <View style={styles.imageFrame}>
                {event.imageFile && !imageFailed ? (
                  <Image
                    source={imageSource(event.id)}
                    style={styles.image}
                    resizeMode="cover"
                    onError={() => setImageFailed(true)}
                  />
                ) : (
                  <View style={styles.imagePlaceholder}>
                    {waitingForImage ? (
                      <>
                        <ActivityIndicator color={colors.accent} />
                        <Text style={styles.placeholderText}>
                          The camera is capturing and uploading…
                        </Text>
                      </>
                    ) : (
                      <Text style={styles.placeholderText}>
                        {imageFailed
                          ? 'The photo could not be downloaded.'
                          : 'No photo was captured for this event. The camera may have been offline.'}
                      </Text>
                    )}
                  </View>
                )}
              </View>

              <Text style={[styles.eventType, { color: tint }]}>{presentation.label}</Text>
              <Text style={styles.eventReason}>{event.reason || 'No reason recorded'}</Text>

              <View style={styles.metaCard}>
                <MetaRow label="When" value={`${formatRelativeTime(event.createdAt)}`} />
                <MetaRow label="Exact time" value={new Date(event.createdAt).toLocaleString()} />
                <MetaRow label="Failed attempts" value={String(event.failedAttempts ?? 0)} />
                <MetaRow label="Reported by" value={event.deviceId ?? 'unknown'} />
                <MetaRow
                  label="Photo"
                  value={
                    event.imageUploadedAt
                      ? `uploaded ${formatRelativeTime(event.imageUploadedAt)}`
                      : event.imagePending
                        ? 'pending'
                        : 'none'
                  }
                />
                <MetaRow label="Event id" value={event.id} last />
              </View>

              <Pressable
                onPress={onReset}
                disabled={resetting}
                style={({ pressed }) => [
                  styles.resetButton,
                  pressed && { opacity: 0.75 },
                  resetting && { opacity: 0.6 },
                ]}
              >
                {resetting ? (
                  <ActivityIndicator color="#fff" size="small" />
                ) : (
                  <Text style={styles.resetText}>Reset security alert</Text>
                )}
              </Pressable>

              <Text style={styles.resetHint}>
                Resetting clears the alert here and tells the door unit to stop the buzzer and
                accept attempts again.
              </Text>
            </>
          ) : null}
        </ScrollView>
      </View>
    </Modal>
  );
}

function MetaRow({ label, value, last }) {
  return (
    <View style={[styles.metaRow, last && { borderBottomWidth: 0 }]}>
      <Text style={styles.metaLabel}>{label}</Text>
      <Text style={styles.metaValue} numberOfLines={2}>
        {value}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background, paddingTop: spacing.xl + spacing.md },

  topBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
  },
  topTitle: { color: colors.text, fontSize: 18, fontWeight: '700' },
  close: { paddingVertical: 6, paddingHorizontal: spacing.sm },
  closeText: { color: colors.accent, fontSize: 15, fontWeight: '600' },

  content: { padding: spacing.md, paddingBottom: spacing.xl },

  imageFrame: {
    borderRadius: radius.lg,
    overflow: 'hidden',
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
    marginBottom: spacing.md,
  },
  image: { width: '100%', aspectRatio: 4 / 3, backgroundColor: colors.surface },
  imagePlaceholder: {
    width: '100%',
    aspectRatio: 4 / 3,
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    padding: spacing.lg,
  },
  placeholderText: { color: colors.textMuted, fontSize: 14, textAlign: 'center', lineHeight: 20 },

  eventType: { fontSize: 22, fontWeight: '700' },
  eventReason: { color: colors.text, fontSize: 15, marginTop: 2, marginBottom: spacing.md },

  metaCard: {
    backgroundColor: colors.surface,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    paddingHorizontal: spacing.md,
    marginBottom: spacing.lg,
  },
  metaRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: spacing.md,
    paddingVertical: spacing.sm + 3,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  metaLabel: { color: colors.textMuted, fontSize: 13 },
  metaValue: { color: colors.text, fontSize: 13, flexShrink: 1, textAlign: 'right' },

  resetButton: {
    backgroundColor: colors.danger,
    borderRadius: radius.md,
    paddingVertical: 14,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 48,
  },
  resetText: { color: '#fff', fontWeight: '700', fontSize: 16 },
  resetHint: {
    color: colors.textFaint,
    fontSize: 12,
    textAlign: 'center',
    marginTop: spacing.sm,
    lineHeight: 18,
  },

  errorBox: {
    backgroundColor: colors.warningSoft,
    borderColor: colors.warning,
    borderWidth: 1,
    borderRadius: radius.md,
    padding: spacing.sm + 4,
    marginBottom: spacing.md,
  },
  errorText: { color: colors.warning, fontSize: 13, lineHeight: 19 },
});

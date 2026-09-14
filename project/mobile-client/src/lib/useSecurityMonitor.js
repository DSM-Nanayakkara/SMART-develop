import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { fetchEvents, fetchStatus, resetSecurityAlert } from './api';
import { notifySecurityEvent } from './notifications';
import { POLL_INTERVAL_MS } from '../config';

/*
 * The one piece of state the whole app runs on.
 *
 * Polls the server, decides what is new, and raises a notification for it.
 * Polling rather than a socket because the door controller is the only thing
 * that pushes, it pushes to the server, and a phone that sleeps its radio
 * would drop a websocket anyway - a poll that fails is simply retried 4 s
 * later with no reconnection logic to get wrong.
 */
export function useSecurityMonitor() {
  const [status, setStatus] = useState(null);
  const [events, setEvents] = useState([]);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [resetting, setResetting] = useState(false);

  /*
   * Timestamp of the newest event we have already told the user about.
   *
   * Seeded on the first successful poll rather than starting at zero,
   * otherwise opening the app would replay a notification for every event in
   * the history. The cost is that events which arrived while the app was
   * closed appear in the list but do not buzz - which is the honest outcome,
   * because a local notification could not have fired then anyway.
   */
  const notifiedUpTo = useRef(null);

  const poll = useCallback(async ({ silent = true } = {}) => {
    try {
      const [statusPayload, eventsPayload] = await Promise.all([
        fetchStatus(),
        fetchEvents(25),
      ]);

      setStatus(statusPayload);
      setEvents(eventsPayload.events ?? []);
      setError(null);

      const list = eventsPayload.events ?? [];

      if (notifiedUpTo.current === null) {
        notifiedUpTo.current = list.length > 0 ? Date.parse(list[0].createdAt) : 0;
      } else {
        const fresh = list
          .filter((event) => Date.parse(event.createdAt) > notifiedUpTo.current)
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));

        if (fresh.length > 0) {
          notifiedUpTo.current = Date.parse(fresh[fresh.length - 1].createdAt);

          // Three strikes in a row would otherwise be three banners stacked on
          // top of each other; the newest is the one worth showing.
          for (const event of fresh.slice(-2)) {
            await notifySecurityEvent(event);
          }
        }
      }
    } catch (err) {
      if (!silent) setError(err);
      else setError((previous) => previous ?? err);
    } finally {
      setLoading(false);
    }
  }, []);

  // Poll while the app is in the foreground, and immediately on return to it
  // so the screen is never showing a stale lock state.
  useEffect(() => {
    let timer = null;

    const start = () => {
      if (timer) return;
      poll();
      timer = setInterval(poll, POLL_INTERVAL_MS);
    };

    const stop = () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    };

    if (AppState.currentState === 'active') start();

    const subscription = AppState.addEventListener('change', (next) => {
      if (next === 'active') start();
      else stop();
    });

    return () => {
      stop();
      subscription.remove();
    };
  }, [poll]);

  const refresh = useCallback(() => poll({ silent: false }), [poll]);

  const resetAlert = useCallback(async () => {
    setResetting(true);
    try {
      await resetSecurityAlert();
      await poll();
      return { ok: true };
    } catch (err) {
      setError(err);
      return { ok: false, error: err };
    } finally {
      setResetting(false);
    }
  }, [poll]);

  return {
    status,
    events,
    error,
    loading,
    resetting,
    refresh,
    resetAlert,
    // True between tapping reset and the controller confirming it has stopped
    // alarming. The button stays disabled and the banner says so.
    awaitingController: status?.security?.resetRequested === true,
  };
}

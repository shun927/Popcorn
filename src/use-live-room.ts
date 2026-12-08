import { useCallback, useEffect, useState } from 'react';
import type { Comment, RoomEvent, RoomState } from '../shared/room';
import { api, ApiError } from './api';

type Live = { room: RoomState; comments: Comment[]; connected: boolean };

export function useLiveRoom(id: string, initial: RoomState, onClosed: () => void) {
  const [live, setLive] = useState<Live>({ room: initial, comments: [], connected: false });

  useEffect(() => {
    let disposed = false;
    let closed = false;
    let attempt = 0;
    let timer: number | undefined;
    let socket: WebSocket | undefined;

    async function reconnect() {
      try {
        await api(`/api/rooms/${id}/view/access`);
      } catch (error) {
        if (error instanceof ApiError && ['room_closed', 'not_found', 'session_required', 'forbidden'].includes(error.code)) {
          if (!disposed) onClosed();
          return;
        }
      }
      if (disposed || closed) return;
      connect();
    }

    function connect() {
      const url = new URL(`/api/rooms/${id}/live`, location.origin);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(url);
      socket.onmessage = ({ data }) => {
        if (disposed) return;
        let event: RoomEvent;
        try {
          event = JSON.parse(data);
        } catch {
          console.warn('Popcorn: ignored a malformed room event');
          return;
        }
        if (event.type === 'room.closed') {
          closed = true;
          onClosed();
          return;
        }
        if (event.type === 'room.snapshot') {
          attempt = 0;
          setLive({ room: event.room, comments: event.comments, connected: true });
          return;
        }
        setLive(previous => {
          if (event.revision <= previous.room.revision) return previous;
          const room = { ...previous.room, revision: event.revision };
          return event.type === 'comment.created'
            ? { ...previous, room, comments: [...previous.comments.slice(-59), event.comment] }
            : { ...previous, room: { ...room, accepting: event.accepting } };
        });
      };
      socket.onclose = () => {
        if (disposed || closed) return;
        setLive(previous => ({ ...previous, connected: false }));
        timer = window.setTimeout(() => void reconnect(), Math.min(500 * (2 ** attempt++), 8000));
      };
    }

    connect();
    return () => {
      disposed = true;
      window.clearTimeout(timer);
      socket?.close();
    };
  }, [id, onClosed]);

  // The policy endpoint answers over HTTP, so apply its result even while the socket reconnects.
  // The next snapshot or revisioned event from the server remains authoritative.
  const applyPolicy = useCallback((accepting: boolean) => {
    setLive(previous => ({ ...previous, room: { ...previous.room, accepting } }));
  }, []);

  return { ...live, applyPolicy };
}

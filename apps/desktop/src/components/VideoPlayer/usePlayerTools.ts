import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { desktopApi } from '@/lib/desktopApi';
import type { PlaybackEngine } from './engines/PlaybackEngine';
import { isBitmapSubtitleCodec } from './helpers';
import { formatSyncOffset, subtitleAlignment } from './syncOffset';
import { parseVttCues, type SubtitleCue } from './subtitleCues';
import type { MediaTrack } from './types';

type Sound = { voice: boolean; normalize: boolean; speed: number };
const standard: Sound = { voice: false, normalize: false, speed: 1 };
function savedSound(key: string): Sound {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '{}') as Partial<Sound>;
    return {
      voice: saved.voice === true,
      normalize: saved.normalize === true,
      speed: typeof saved.speed === 'number' && saved.speed >= 0.25 && saved.speed <= 3 ? saved.speed : 1,
    };
  } catch {
    return standard;
  }
}

export function usePlayerSound(
  profile: string | undefined,
  title: string | undefined,
  engine: RefObject<PlaybackEngine | null>,
  session: string | null,
  active: boolean,
) {
  const key = 'loom:sound:' + JSON.stringify([profile, title]);
  const [value, set] = useState(() => ({ key, ...savedSound(key) }));
  const sound = value.key === key ? value : savedSound(key);
  const [error, fail] = useState('');
  const settings = useRef<Sound>(sound);
  useEffect(() => {
    settings.current = sound;
  }, [sound]);
  const change = useCallback(
    (patch: Partial<Sound>) => {
      const next = { ...settings.current, ...patch, key };
      settings.current = next;
      set(next);
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {
        fail('Settings apply for this session only.');
      }
    },
    [key],
  );
  const { voice, normalize } = sound;
  useEffect(() => {
    const current = engine.current;
    if (!active || !current?.shapeAudio) return;
    let disposed = false;
    void current
      .shapeAudio(voice, normalize)
      .then(() => {
        if (!disposed) fail('');
      })
      .catch(() => {
        if (!disposed && (voice || normalize)) fail('This audio filter is unavailable in the current player.');
      });
    return () => {
      disposed = true;
    };
  }, [session, active, voice, normalize, engine]);
  return { change, sound, error };
}

export function useSubtitleAlignment(
  file: string,
  key: string,
  cues: SubtitleCue[],
  tracks: MediaTrack[],
  external: boolean,
  setDelay: (value: number) => void,
) {
  const source = useMemo(() => ({ file, key, cues, token: Symbol('captions') }), [file, key, cues]);
  const track = source.token;
  const [status, setStatus] = useState<{ track: symbol; text: string }>();
  const notify = (text: string) => setStatus({ track, text });
  const message = status?.track === track ? status.text : '';
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    return () => {
      pending.current?.abort();
    };
  }, [track]);
  const reference = tracks.findIndex(
    (track) =>
      track.index >= 0 &&
      !track.forced &&
      !isBitmapSubtitleCodec(track.codec) &&
      !/signs|forced|commentary/i.test(track.title || ''),
  );
  if (!external || reference < 0 || !cues.length) return undefined;
  const align = async () => {
    pending.current?.abort();
    const controller = new AbortController();
    pending.current = controller;
    notify('Comparing dialogue…');
    try {
      const { url } = await desktopApi.getSubtitleUrl(source.file, reference);
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) throw new Error();
      const matched = subtitleAlignment(source.cues, parseVttCues(await response.text()));
      if (controller.signal.aborted) return;
      if (matched === null) {
        notify('No consistent match. Timing stayed unchanged.');
        return;
      }
      setDelay(matched);
      notify('Aligned · ' + formatSyncOffset(matched));
    } catch {
      if (!controller.signal.aborted) notify('Could not read the reference track. Adjust timing manually.');
    }
  };
  return {
    align: () => {
      void align();
    },
    message,
  };
}

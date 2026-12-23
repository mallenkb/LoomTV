import { useCallback, useRef, type RefObject } from 'react';
import { addonProgressKey, rememberAddonVideo } from '@/lib/addonWatchHistory';
import { saveProgress as saveResumeProgress } from '@/lib/progress';
import type { VideoPlayerProps } from './types';

const PROGRESS_SAVE_INTERVAL_MS = 2000;
export function usePlaybackPersistence(
  filePath: string,
  profileId: string | undefined,
  isLiveStreamRef: RefObject<boolean>,
  addonTarget: VideoPlayerProps['addonTarget'],
  artwork: VideoPlayerProps['artwork'],
) {
  const lastProgressSaveRef = useRef(0);
  const lastProgressWriteRef = useRef<{
    profileId: string | undefined;
    path: string;
    position: number;
    duration: number;
    request: Promise<void>;
  } | null>(null);
  const confirmedAddonPlaybackRef = useRef<string | null>(null);
  const rememberedAddonPlaybackRef = useRef<string | null>(null);
  // Every progress write in this component goes through here so a live channel
  // cannot leave a resume point behind, whichever engine reported the position.
  const savePlaybackProgress = useCallback(
    (path: string, position: number, duration: number): Promise<void> => {
      if (isLiveStreamRef.current) return Promise.resolve();
      const previous = lastProgressWriteRef.current;
      if (
        previous?.profileId === profileId &&
        previous?.path === path &&
        previous.position === position &&
        previous.duration === duration
      )
        return previous.request;
      const progressPath = addonTarget ? addonProgressKey(addonTarget) : path;
      if (
        addonTarget &&
        profileId &&
        position > 10 &&
        duration > 0 &&
        confirmedAddonPlaybackRef.current === path &&
        rememberedAddonPlaybackRef.current !== path
      ) {
        rememberAddonVideo(profileId, addonTarget, artwork);
        rememberedAddonPlaybackRef.current = path;
      }
      const request = saveResumeProgress(progressPath, position, duration, profileId).catch((error) => {
        if (lastProgressWriteRef.current?.request === request) lastProgressWriteRef.current = null;
        throw error;
      });
      lastProgressWriteRef.current = { profileId: profileId, path, position, duration, request };
      return request;
    },
    [profileId, addonTarget, artwork, isLiveStreamRef],
  );

  const checkpoint = useCallback(
    (position: number, duration: number) => {
      const now = Date.now();
      if (!(position > 10 && duration > 0) || now - lastProgressSaveRef.current < PROGRESS_SAVE_INTERVAL_MS)
        return;
      lastProgressSaveRef.current = now;
      void savePlaybackProgress(filePath, position, duration).catch(() => {
        // The write journal reports failures and retries pending records.
      });
    },
    [filePath, savePlaybackProgress],
  );
  return { lastProgressSaveRef, confirmedAddonPlaybackRef, savePlaybackProgress, checkpoint };
}

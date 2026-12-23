import { useCallback, useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import { saveProgress as savePlaybackProgress } from '@/lib/progress';
import { WATCHED_THRESHOLD } from './constants';
import type { EpisodeFile } from './types';
import type { PlaybackEngine } from './engines/PlaybackEngine';

type UpdatePlaybackSnapshot = (
  position: number,
  duration?: number,
  options?: { forceReact?: boolean },
) => void;

type EpisodeNavigationOptions = {
  saveProgress?: typeof savePlaybackProgress;
  /** Asked before an episode that ended on its own starts the next; false holds it. */
  allowAutomaticNext?: () => boolean;
  currentEpisode: number;
  currentSeason: number;
  duration: number;
  episodeFiles: EpisodeFile[];
  filePath: string;
  nextEpisode: EpisodeFile | null;
  onEpisodeChange?: (filePath: string, season: number, episode: number) => void;
  playableEpisodes: EpisodeFile[];
  position: number;
  playbackPositionRef: RefObject<number>;
  playbackDurationRef: RefObject<number>;
  playbackEngineRef: RefObject<PlaybackEngine | null>;
  probedDurationRef: RefObject<number>;
  pendingEpisodeTransitionRef: RefObject<string | null>;
  setPaused: Dispatch<SetStateAction<boolean>>;
  setProgressRevision: Dispatch<SetStateAction<number>>;
  suppressPauseIntentUntilMsRef: RefObject<number>;
  updatePlaybackSnapshot: UpdatePlaybackSnapshot;
  userPausedRef: RefObject<boolean>;
  videoRef: RefObject<HTMLVideoElement | null>;
};

export function useEpisodeNavigation({
  saveProgress = savePlaybackProgress,
  allowAutomaticNext,
  currentEpisode,
  currentSeason,
  duration,
  episodeFiles,
  filePath,
  nextEpisode,
  onEpisodeChange,
  playableEpisodes,
  position,
  playbackPositionRef,
  playbackDurationRef,
  playbackEngineRef,
  probedDurationRef,
  pendingEpisodeTransitionRef,
  setPaused,
  setProgressRevision,
  suppressPauseIntentUntilMsRef,
  updatePlaybackSnapshot,
  userPausedRef,
  videoRef,
}: EpisodeNavigationOptions) {
  const transitionToEpisode = useCallback((next: EpisodeFile) => {
    if (!onEpisodeChange || !next.filePath || next.filePath === filePath) return;

    if (pendingEpisodeTransitionRef.current) return;
    // Read the live clock rather than the throttled React position. A natural
    // completion has already advanced this clock to the full duration.
    void saveProgress(filePath, playbackPositionRef.current, playbackDurationRef.current || probedDurationRef.current);
    pendingEpisodeTransitionRef.current = next.filePath;
    userPausedRef.current = false;
    suppressPauseIntentUntilMsRef.current = performance.now() + 2000;
    const video = videoRef.current;
    if (playbackEngineRef.current) void playbackEngineRef.current.pause().catch(() => undefined);
    if (video) {
      video.autoplay = false;
      video.pause();
    }
    setPaused(true);
    onEpisodeChange(next.filePath, next.season, next.episode);
  }, [
    filePath,
    onEpisodeChange,
    playbackPositionRef,
    playbackDurationRef,
    probedDurationRef,
    saveProgress,
    pendingEpisodeTransitionRef,
    playbackEngineRef,
    setPaused,
    suppressPauseIntentUntilMsRef,
    userPausedRef,
    videoRef,
  ]);

  const goToEpisode = useCallback((season: number, episode: number) => {
    const next = episodeFiles.find((item) => item.season === season && item.episode === episode);
    if (next) transitionToEpisode(next);
  }, [episodeFiles, transitionToEpisode]);

  const goToPreviousEpisode = useCallback(() => {
    const currentIndex = playableEpisodes.findIndex((item) => (
      item.season === currentSeason && item.episode === currentEpisode
    ));
    const previous = currentIndex > 0 ? playableEpisodes[currentIndex - 1] : undefined;
    if (previous) goToEpisode(previous.season, previous.episode);
  }, [currentEpisode, currentSeason, goToEpisode, playableEpisodes]);

  const goToNextEpisode = useCallback(() => {
    if (nextEpisode) goToEpisode(nextEpisode.season, nextEpisode.episode);
  }, [goToEpisode, nextEpisode]);

  const markCurrentEpisodeComplete = useCallback(() => {
    const videoDuration = Number.isFinite(videoRef.current?.duration) ? Number(videoRef.current?.duration) : 0;
    const completeDuration = duration || playbackDurationRef.current || probedDurationRef.current || videoDuration;
    if (completeDuration <= 0) return;
    updatePlaybackSnapshot(completeDuration, completeDuration, { forceReact: true });
    void saveProgress(filePath, completeDuration, completeDuration);
    setProgressRevision((revision) => revision + 1);
  }, [
    duration,
    filePath,
    saveProgress,
    playbackDurationRef,
    probedDurationRef,
    setProgressRevision,
    updatePlaybackSnapshot,
    videoRef,
  ]);

  const playNextEpisodeNow = useCallback((forceComplete = false) => {
    if (!nextEpisode) return;
    if (forceComplete || (duration > 0 && position / duration >= WATCHED_THRESHOLD)) {
      markCurrentEpisodeComplete();
    }
    goToEpisode(nextEpisode.season, nextEpisode.episode);
  }, [duration, goToEpisode, markCurrentEpisodeComplete, nextEpisode, position]);

  const scheduleNextEpisode = useCallback(() => {
    if (!nextEpisode || !onEpisodeChange || nextEpisode.filePath === filePath) return;
    goToEpisode(nextEpisode.season, nextEpisode.episode);
  }, [filePath, goToEpisode, nextEpisode, onEpisodeChange]);

  // An episode that ended on its own: start the next one unless the viewer
  // should be asked whether they are still watching.
  const autoAdvance = useCallback(() => {
    if (allowAutomaticNext && !allowAutomaticNext()) return;
    scheduleNextEpisode();
  }, [allowAutomaticNext, scheduleNextEpisode]);

  const latestPlaybackRef = useRef({
    nextEpisodeFile: nextEpisode,
    markCurrentEpisodeComplete,
    scheduleNextEpisode,
    autoAdvance,
  });

  useEffect(() => {
    latestPlaybackRef.current = {
      nextEpisodeFile: nextEpisode,
      markCurrentEpisodeComplete,
      scheduleNextEpisode,
      autoAdvance,
    };
  }, [autoAdvance, markCurrentEpisodeComplete, nextEpisode, scheduleNextEpisode]);

  return {
    goToEpisode,
    handleNextEpisode: goToNextEpisode,
    handlePrevEpisode: goToPreviousEpisode,
    latestEpisodePlaybackRef: latestPlaybackRef,
    markCurrentEpisodeComplete,
    playNextEpisodeNow,
    scheduleNextEpisode,
  };
}

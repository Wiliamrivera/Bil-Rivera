import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowDownAZ,
  FolderPlus,
  ListMusic,
  Loader2,
  Pencil,
  Play,
  Plus,
  Trash2,
  Undo2,
  Volume2,
  X,
} from 'lucide-react';
import { useTrackPointerReorder } from '../hooks/useTrackPointerReorder';
import { TranslationDict } from '../i18n/translations';
import { PracticeTrack, Setlist } from '../types/studio';
import { areTracksAlphabetical } from '../utils/trackUtils';

interface SetlistsViewProps {
  t: TranslationDict;
  tracks: PracticeTrack[];
  setlists: Setlist[];
  activeTrackId: string;
  isPlaying?: boolean;
  isImporting: boolean;
  onSelectTrack: (trackId: string) => void;
  onSelectSetlist: (setlistId: string) => void;
  onCreateSetlist: (name: string) => void;
  onDeleteSetlist: (setlistId: string) => void;
  onToggleTrackInSetlist: (setlistId: string, trackId: string) => void;
  onMoveTrackInSetlist?: (setlistId: string, trackId: string, dir: -1 | 1) => void;
  onReorderSetlist?: (setlistId: string, orderedIds: string[]) => void;
  onSortSetlistAlphabetical: (setlistId: string) => void;
  onResetSetlistOrder: (setlistId: string) => void;
  onRequestRenameTrack?: (track: PracticeTrack) => void;
  onOpenUploadModal?: (isNewPlaylist?: boolean) => void;
  onPrewarmTrack?: (trackId: string) => void;
  onPrefetchTracks?: (trackIds: string[]) => () => void;
}

export const SetlistsView: React.FC<SetlistsViewProps> = React.memo(({
  t,
  tracks,
  setlists,
  activeTrackId,
  isPlaying = false,
  isImporting,
  onSelectTrack,
  onSelectSetlist,
  onCreateSetlist,
  onDeleteSetlist,
  onToggleTrackInSetlist,
  onReorderSetlist,
  onSortSetlistAlphabetical,
  onResetSetlistOrder,
  onRequestRenameTrack,
  onOpenUploadModal,
  onPrewarmTrack,
  onPrefetchTracks,
}) => {
  const [newName, setNewName] = useState('');
  const [openedPlaylistId, setOpenedPlaylistId] = useState<string | null>(null);

  const openedSetlist = useMemo(
    () => (openedPlaylistId ? setlists.find((s) => s.id === openedPlaylistId) || null : null),
    [openedPlaylistId, setlists]
  );

  const trackMap = useMemo(() => new Map(tracks.map((tr) => [tr.id, tr])), [tracks]);

  const displayedTracks = useMemo(
    () =>
      openedSetlist
        ? openedSetlist.trackIds
            .map((id) => trackMap.get(id))
            .filter((tr): tr is PracticeTrack => Boolean(tr))
        : [],
    [openedSetlist, trackMap]
  );

  const handleReorderOpened = useCallback(
    (orderedIds: string[]) => {
      if (!openedSetlist || !onReorderSetlist) return;
      onReorderSetlist(openedSetlist.id, orderedIds);
    },
    [onReorderSetlist, openedSetlist]
  );

  const {
    draggingId,
    displayTracks,
    registerRowRef,
    startHold,
    clearHoldTimer,
    isDragBlockingClick,
  } = useTrackPointerReorder({
    tracks: displayedTracks,
    isActive: Boolean(openedSetlist),
    onReorderTracks: handleReorderOpened,
  });

  useEffect(() => {
    if (!onPrefetchTracks || displayedTracks.length === 0) return;
    return onPrefetchTracks(displayedTracks.slice(0, 10).map((tr) => tr.id));
  }, [displayedTracks, onPrefetchTracks]);

  const isDisplayedAlphabetical = useMemo(
    () => areTracksAlphabetical(displayedTracks),
    [displayedTracks]
  );

  const canResetOpenedOrder = Boolean(
    openedSetlist?.previousTrackIds &&
      openedSetlist.previousTrackIds.length > 0 &&
      (openedSetlist.previousTrackIds.length !== openedSetlist.trackIds.length ||
        openedSetlist.previousTrackIds.some((id, idx) => id !== openedSetlist.trackIds[idx]))
  );

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = newName.trim();
    if (!trimmed) return;
    onCreateSetlist(trimmed);
    setNewName('');
  };

  return (
    <div className="flex flex-col gap-4">
      {/* Top Playlist Card */}
      <aside className="flex flex-col gap-4 bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-xl p-4 shadow-sm dark:shadow-none">
        <div className="flex items-center justify-center">
          <h2 className="text-base font-bold text-slate-900 dark:text-zinc-100 text-center">{t.setlists.title}</h2>
        </div>

        <form onSubmit={handleCreate} className="flex items-center gap-2">
          <input
            type="text"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder={t.setlists.createNamePlaceholder}
            className="flex-1 min-w-0 h-10 px-3 rounded-lg bg-[var(--surface-base)] border border-[var(--surface-border)] text-sm text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:outline-none focus:border-amber-500"
          />
          <button
            type="submit"
            disabled={!newName.trim()}
            className="h-10 px-3.5 rounded-lg bg-amber-500 text-[var(--accent-fg)] font-semibold text-sm flex items-center gap-1.5 hover:bg-amber-400 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FolderPlus className="w-4 h-4 shrink-0" />
            <span>{t.setlists.newSetlist}</span>
          </button>
        </form>

        {setlists.length === 0 ? (
          <p className="text-xs text-slate-500 dark:text-zinc-400 text-center py-2">{t.setlists.noPlaylists}</p>
        ) : (
          <div className="flex flex-col divide-y divide-[var(--surface-border-subtle)]">
            {setlists.map((sl) => {
              const isOpened = openedPlaylistId === sl.id;
              return (
                <div
                  key={sl.id}
                  className={`flex items-center justify-between py-2 px-2.5 sm:px-3 rounded-lg transition-colors gap-2 ${
                    isOpened
                      ? 'bg-amber-500/15 dark:bg-[var(--surface-control)] text-amber-800 dark:text-amber-400'
                      : 'text-slate-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-[var(--surface-control)]/60'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      onSelectSetlist(sl.id);
                      setOpenedPlaylistId((prev) => (prev === sl.id ? null : sl.id));
                    }}
                    className="flex-1 flex items-center gap-2.5 min-w-0 text-left cursor-pointer min-h-[40px] py-1"
                  >
                    <ListMusic className="w-4 h-4 shrink-0" />
                    <span className="text-sm font-medium truncate">{sl.name}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (openedPlaylistId === sl.id) {
                        setOpenedPlaylistId(null);
                      }
                      onDeleteSetlist(sl.id);
                    }}
                    title={t.setlists.remove}
                    aria-label={t.setlists.remove}
                    className="min-w-[40px] min-h-[40px] rounded-lg flex items-center justify-center text-slate-500 dark:text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-slate-200/70 dark:hover:bg-[var(--surface-base)]/50 transition-colors cursor-pointer shrink-0"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </aside>

      {/* Selected Playlist Tracks Block — Hidden until user clicks a playlist */}
      {openedSetlist && (
        <section className="flex flex-col gap-4">
          <div className="bg-[var(--surface-card)] border border-[var(--surface-border-subtle)] rounded-xl overflow-hidden shadow-sm dark:shadow-none">
            {/* Playlist Header */}
            <div className="px-3 sm:px-4 py-3 border-b border-[var(--surface-border-subtle)] flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <h3 className="text-sm font-semibold text-slate-900 dark:text-zinc-100 truncate">
                  {openedSetlist.name}
                </h3>
                <span className="text-xs font-mono tabular-nums text-slate-500 dark:text-zinc-400 whitespace-nowrap shrink-0">
                  {displayedTracks.length} {t.setlists.tracksCount}
                </span>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  disabled={isImporting}
                  onClick={() => {
                    onSelectSetlist(openedSetlist.id);
                    onOpenUploadModal?.(openedSetlist.trackIds.length === 0);
                  }}
                  className="min-h-[38px] px-3 rounded-lg bg-amber-500 hover:bg-amber-400 disabled:opacity-60 text-[var(--accent-fg)] text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer"
                >
                  {isImporting ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                  ) : (
                    <Plus className="w-3.5 h-3.5 shrink-0" />
                  )}
                  <span>{isImporting ? t.uploadModal.uploadingShort : t.setlists.addToPlaylist}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setOpenedPlaylistId(null)}
                  aria-label={t.setlists.closePicker}
                  className="min-w-[38px] min-h-[38px] rounded-lg bg-[var(--surface-control)] border border-[var(--surface-border)] flex items-center justify-center text-slate-500 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200 cursor-pointer shrink-0"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Sub-bar: Instructions & Reorder controls */}
            {displayedTracks.length > 1 && (
              <div className="px-3 sm:px-4 py-2 border-b border-[var(--surface-border-subtle)] bg-[var(--surface-base)] flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-slate-500 dark:text-zinc-400 truncate">
                  {draggingId ? (
                    <span className="font-semibold text-amber-700 dark:text-amber-400">
                      {t.live.movingTrack}
                    </span>
                  ) : (
                    t.live.playlistTracksHint
                  )}
                </span>

                <div className="flex items-center gap-2 ml-auto shrink-0">
                  <button
                    type="button"
                    onClick={() => onSortSetlistAlphabetical(openedSetlist.id)}
                    disabled={isDisplayedAlphabetical}
                    className={`min-h-[34px] px-2.5 rounded-lg border text-xs font-semibold flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                      isDisplayedAlphabetical
                        ? 'bg-amber-500/15 border-amber-500/40 text-amber-800 dark:text-amber-300 cursor-default'
                        : 'bg-white dark:bg-[var(--surface-control)] border-[var(--surface-border)] hover:border-amber-500/60 text-slate-700 dark:text-zinc-200'
                    }`}
                  >
                    <ArrowDownAZ className="w-3.5 h-3.5 shrink-0" />
                    <span>{t.setlists.sortAlphabetical}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => onResetSetlistOrder(openedSetlist.id)}
                    disabled={!canResetOpenedOrder}
                    title={t.setlists.resetOrderTitle}
                    className="min-h-[34px] px-2.5 rounded-lg border border-[var(--surface-border)] bg-white dark:bg-[var(--surface-control)] hover:border-slate-400 dark:hover:border-zinc-500 disabled:opacity-35 disabled:cursor-not-allowed text-xs font-semibold text-slate-700 dark:text-zinc-200 flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
                  >
                    <Undo2 className="w-3.5 h-3.5 shrink-0 text-amber-700 dark:text-amber-400" />
                    <span>{t.setlists.resetOrder}</span>
                  </button>
                </div>
              </div>
            )}

            {/* Track rows */}
            {displayedTracks.length === 0 ? (
              <div className="p-8 text-center flex flex-col items-center gap-2">
                <p className="text-sm text-slate-500 dark:text-zinc-400">{t.setlists.emptySetlist}</p>
              </div>
            ) : (
              <div
                data-no-tab-swipe={draggingId ? 'true' : undefined}
                className={`divide-y divide-[var(--surface-border-subtle)] ${
                  draggingId ? 'select-none touch-none' : ''
                }`}
              >
                {displayTracks.map((track) => {
                  const isCurrent = track.id === activeTrackId;
                  const isHeld = draggingId === track.id;
                  const anotherHeld = draggingId !== null && !isHeld;

                  return (
                    <div
                      key={track.id}
                      data-track-id={track.id}
                      ref={(el) => registerRowRef(track.id, el)}
                      onMouseEnter={() => onPrewarmTrack?.(track.id)}
                      onPointerDown={(e) => {
                        onPrewarmTrack?.(track.id);
                        startHold(e, track.id, 240);
                      }}
                      onContextMenu={(e) => e.preventDefault()}
                      onClick={() => {
                        if (isDragBlockingClick()) return;
                        onSelectTrack(track.id);
                      }}
                      className={`${draggingId ? '' : 'perf-list-row '}min-h-[52px] sm:min-h-[56px] px-3 sm:px-4 py-2.5 sm:py-3 flex items-center justify-between gap-3 transition-colors select-none ${
                        isHeld
                          ? 'relative z-20 bg-amber-500/20 dark:bg-amber-500/25 border-y-2 border-amber-500 dark:border-amber-400 shadow-xl scale-[1.01] ring-2 ring-amber-500/40 rounded-lg cursor-grabbing'
                          : isCurrent
                            ? 'bg-amber-500/10 hover:bg-amber-500/15 cursor-grab active:cursor-grabbing'
                            : 'hover:bg-slate-50 dark:hover:bg-[var(--surface-control)]/50 cursor-grab active:cursor-grabbing'
                      } ${anotherHeld ? 'opacity-50' : ''}`}
                    >
                      {/* Left: Play/Select button + Song Title */}
                      <div className="flex items-center gap-2.5 sm:gap-3 min-w-0 flex-1">
                        <button
                          type="button"
                          onPointerDown={(e) => {
                            e.stopPropagation();
                          }}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSelectTrack(track.id);
                          }}
                          aria-label={isCurrent && isPlaying ? t.transport.pause : t.transport.play}
                          className={`w-9 h-9 sm:w-10 sm:h-10 rounded-lg flex items-center justify-center shrink-0 cursor-pointer transition-colors ${
                            isCurrent
                              ? 'bg-amber-500 text-[var(--accent-fg)] shadow-sm'
                              : 'bg-[var(--surface-control)] text-slate-700 dark:text-zinc-300 border border-[var(--surface-border-subtle)] hover:border-amber-500/60'
                          }`}
                        >
                          {isCurrent && isPlaying ? (
                            <Volume2 className="w-4 h-4 animate-pulse" />
                          ) : (
                            <Play className="w-4 h-4 fill-current ml-0.5" />
                          )}
                        </button>

                        <span
                          className={`text-sm sm:text-base font-semibold truncate block flex-1 min-w-0 ${
                            isHeld || isCurrent
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-slate-900 dark:text-zinc-100'
                          }`}
                        >
                          {track.title}
                        </span>
                      </div>

                      {/* Right: Pencil (edit/rename) and Trash (remove) */}
                      <div className="flex items-center gap-1 shrink-0">
                        {onRequestRenameTrack && (
                          <button
                            type="button"
                            onPointerDown={(e) => {
                              e.stopPropagation();
                              clearHoldTimer();
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              onRequestRenameTrack(track);
                            }}
                            title={t.live.renameTrackTitle}
                            aria-label={t.live.renameTrackTitle}
                            className="min-w-[42px] min-h-[42px] rounded-lg flex items-center justify-center text-slate-500 dark:text-zinc-400 hover:text-amber-700 dark:hover:text-amber-400 hover:bg-amber-500/15 cursor-pointer shrink-0 transition-colors"
                          >
                            <Pencil className="w-4 h-4" />
                          </button>
                        )}
                        <button
                          type="button"
                          onPointerDown={(e) => {
                            e.stopPropagation();
                            clearHoldTimer();
                          }}
                          onClick={(e) => {
                            e.stopPropagation();
                            onToggleTrackInSetlist(openedSetlist.id, track.id);
                          }}
                          title={t.setlists.remove}
                          aria-label={t.setlists.remove}
                          className="min-w-[42px] min-h-[42px] rounded-lg flex items-center justify-center text-slate-500 dark:text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/15 cursor-pointer shrink-0 transition-colors"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      )}
    </div>
  );
});

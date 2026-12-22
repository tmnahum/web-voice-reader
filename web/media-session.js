// Browser media controls otherwise act on just the current WAV. Treat the
// entire narration as one track, including seeks across clip boundaries.
export function createMediaControls(handlers) {
  const session = window.navigator.mediaSession;
  let active = false, lastTime, lastRate, lastDuration;
  function actions(enabled) {
    for (const [name, handler] of Object.entries(handlers)) {
      try { session.setActionHandler(name, enabled ? handler : null); }
      catch { /* Devices implement different subsets of the actions. */ }
    }
  }
  return {
    connect(title, voice) {
      if (!session) return;
      if (!active) actions(true);
      active = true;
      lastTime = undefined;
      try {
        session.metadata = new window.MediaMetadata({
          title, artist:'Voicesite · ' + voice,
          artwork:[{src:'/favicon.png',sizes:'64x64',type:'image/png'}],
        });
      } catch { /* Native controls still work without custom metadata. */ }
    },
    playing(value) {
      if (!active) return;
      const state = value ? 'playing' : 'paused';
      if (session.playbackState === state) return;
      lastTime = undefined;
      try { session.playbackState = state; } catch { /* Read-only in some browsers. */ }
    },
    position({current,total}, rate) {
      if (!active || !session.setPositionState || !(total > 0)) return;
      if (rate === lastRate && total === lastDuration && Math.abs(current - lastTime) < 1) return;
      lastTime = current;
      lastRate = rate;
      lastDuration = total;
      try {
        session.setPositionState({duration:total,position:Math.max(0,Math.min(total,current)),playbackRate:rate});
      } catch { /* The player still has its own timeline. */ }
    },
    clear() {
      if (!active) return;
      active = false;
      actions(false);
      try { session.metadata = null; session.playbackState = 'none'; session.setPositionState?.(); }
      catch { /* No further actions remain bound to this page. */ }
    },
  };
}

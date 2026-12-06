import { getAllDiaries, getLatestDiaryQuote } from './memory.js';
import { getTotalZombieKills } from './zombies.js';
import { finalizeRecordingsOnEpisodeEnd, hasUnsavedClips, triggerClipDownload } from './cinematics.js';

// === EPISODE_OVERLAY ===
const params = new URLSearchParams(window.location.search);
const _daysParam = params.has('days') ? parseInt(params.get('days'), 10) : NaN;
const RUN_LENGTH_DAYS = Number.isFinite(_daysParam) && _daysParam >= 1 ? Math.min(365, _daysParam) : 30;

let episodeEnded = false;

function isEpisodeEnded() {
  return episodeEnded;
}

function showEpisodeDawnCard(dayNum, aliveCount, showDayCardFn) {
  const quote = getLatestDiaryQuote();
  const daysLeft = Math.max(0, RUN_LENGTH_DAYS - dayNum);
  const siegeNote = dayNum === RUN_LENGTH_DAYS
    ? ' · 🚁 RESCUE CHOPPER ARRIVING!'
    : daysLeft <= 4
      ? ` · FINAL SIEGE (${daysLeft}d LEFT)`
      : '';
  const sub = `SURVIVORS LEFT: ${aliveCount} · DAY ${dayNum} OF ${RUN_LENGTH_DAYS}${siegeNote}`;
  if (showDayCardFn) {
    showDayCardFn(`DAY ${dayNum}`, sub, quote);
  }
}

function checkEpisodeEnd(dayNum, allSurvivors, totalKills, chopperDeparted = false) {
  if (episodeEnded) return true;
  const alive = allSurvivors.filter((s) => !s.dead);
  const extracted = allSurvivors.filter((s) => s.extracted);
  const leftBehind = allSurvivors.filter((s) => !s.dead && !s.extracted);
  const reachedEnd = chopperDeparted || dayNum > RUN_LENGTH_DAYS || alive.length === 0;
  if (!reachedEnd) return false;

  episodeEnded = true;
  const screenEl = document.getElementById('episode-end-screen');
  const titleEl = document.getElementById('end-title');
  const statsEl = document.getElementById('end-stats');
  const diariesEl = document.getElementById('end-diaries');
  const copyBtn = document.getElementById('end-copy-btn');
  const restartBtn = document.getElementById('end-restart-btn');

  if (titleEl) {
    if (extracted.length > 0) {
      titleEl.textContent = `🚁 EXTRACTION COMPLETE — ${extracted.length} ESCAPED!`;
    } else if (alive.length > 0) {
      titleEl.textContent = `DAY ${RUN_LENGTH_DAYS} ENDED — CHOPPER DEPARTED`;
    } else {
      titleEl.textContent = `ALL SURVIVORS LOST — DAY ${dayNum}`;
    }
  }
  if (statsEl) {
    const extNames = extracted.length ? extracted.map((s) => s.name).join(', ') : 'None';
    const leftNames = leftBehind.length ? leftBehind.map((s) => s.name).join(', ') : 'None';
    statsEl.innerHTML =
      `<div><b>🚁 Escaped on Helicopter:</b> ${extNames} (${extracted.length}/${allSurvivors.length})</div>` +
      (leftBehind.length ? `<div><b>Left Behind Alive:</b> ${leftNames}</div>` : '') +
      `<div><b>Days Reached:</b> ${Math.min(dayNum, RUN_LENGTH_DAYS)} / ${RUN_LENGTH_DAYS}</div>` +
      `<div><b>Zombies Eliminated:</b> ${Math.max(Number(totalKills) || 0, getTotalZombieKills())}</div>`;
  }
  const diaries = getAllDiaries();
  if (diariesEl) {
    if (!diaries.length) {
      diariesEl.innerHTML = '<div style="color:#9fb3cc;">No diary entries recorded during this run.</div>';
    } else {
      diariesEl.innerHTML = diaries
        .slice()
        .reverse()
        .map((d) => `<div class="diary-item"><div class="diary-meta">Day ${d.day} · ${d.author}</div><div class="diary-txt">${d.text.replace(/</g, '&lt;')}</div></div>`)
        .join('');
    }
  }
  if (copyBtn) {
    copyBtn.onclick = () => {
      const txt = diaries.slice().reverse().map((d) => `[Day ${d.day} - ${d.author}] ${d.text}`).join('\n');
      if (navigator.clipboard && txt) {
        navigator.clipboard.writeText(txt).then(() => { copyBtn.textContent = 'Copied!'; }).catch(() => {});
      }
    };
  }
  // === FIX_V0910_8_RECORDING (c) === (Finalize any live recording on death/end, show 1-tap Save button, guard Restart against losing unsaved clips!)
  const saveRecBtn = document.getElementById('end-save-rec-btn');
  const recStatusEl = document.getElementById('end-rec-status');
  let restartConfirmed = false;
  const endReason = extracted.length > 0 ? 'extraction' : alive.length === 0 ? `day${dayNum}-loss` : `day${dayNum}-end`;

  finalizeRecordingsOnEpisodeEnd(endReason, (clip) => {
    if (clip && saveRecBtn) {
      saveRecBtn.style.display = 'inline-flex';
      saveRecBtn.textContent = `💾 Save Recording (${(clip.size / 1048576).toFixed(1)} MB)`;
      if (recStatusEl) {
        recStatusEl.style.display = 'block';
        recStatusEl.textContent = `Recording finalized (${clip.name}). Tap Save Recording before starting a new run.`;
      }
      saveRecBtn.onclick = () => {
        triggerClipDownload(clip);
        clip.saved = true;
        saveRecBtn.textContent = '✓ Saved!';
        if (recStatusEl) recStatusEl.textContent = `Saved ${clip.filename} (also in Clips drawer).`;
      };
    }
  });

  if (restartBtn) {
    restartBtn.onclick = () => {
      if (hasUnsavedClips() && !restartConfirmed) {
        restartConfirmed = true;
        restartBtn.textContent = 'Discard & Restart?';
        if (recStatusEl) {
          recStatusEl.style.display = 'block';
          recStatusEl.textContent = 'Unsaved clip in memory! Tap Save Recording first, or tap Restart again to discard.';
        }
        return;
      }
      window.location.reload();
    };
  }
  if (screenEl) screenEl.classList.add('open');
  return true;
}

export { RUN_LENGTH_DAYS, checkEpisodeEnd, isEpisodeEnded, showEpisodeDawnCard };

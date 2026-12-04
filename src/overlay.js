import { getAllDiaries, getLatestDiaryQuote } from './memory.js';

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
  const sub = `SURVIVORS LEFT: ${aliveCount} · DAY ${dayNum} OF ${RUN_LENGTH_DAYS}`;
  if (showDayCardFn) {
    showDayCardFn(`DAY ${dayNum}`, sub, quote);
  }
}

function checkEpisodeEnd(dayNum, allSurvivors, totalKills) {
  if (episodeEnded) return true;
  const alive = allSurvivors.filter((s) => !s.dead);
  const reachedEnd = dayNum > RUN_LENGTH_DAYS || alive.length === 0;
  if (!reachedEnd) return false;

  episodeEnded = true;
  const screenEl = document.getElementById('episode-end-screen');
  const titleEl = document.getElementById('end-title');
  const statsEl = document.getElementById('end-stats');
  const diariesEl = document.getElementById('end-diaries');
  const copyBtn = document.getElementById('end-copy-btn');
  const restartBtn = document.getElementById('end-restart-btn');

  if (titleEl) {
    titleEl.textContent = alive.length > 0
      ? `EPISODE COMPLETE — DAY ${RUN_LENGTH_DAYS} SURVIVED!`
      : `ALL SURVIVORS LOST — DAY ${dayNum}`;
  }
  if (statsEl) {
    const names = alive.length ? alive.map((s) => s.name).join(', ') : 'None';
    statsEl.innerHTML =
      `<div><b>Survived:</b> ${names} (${alive.length}/${allSurvivors.length})</div>` +
      `<div><b>Days Lived:</b> ${Math.min(dayNum, RUN_LENGTH_DAYS)} / ${RUN_LENGTH_DAYS}</div>` +
      `<div><b>Zombies Eliminated:</b> ${totalKills}</div>`;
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
  if (restartBtn) {
    restartBtn.onclick = () => window.location.reload();
  }
  if (screenEl) screenEl.classList.add('open');
  return true;
}

export { RUN_LENGTH_DAYS, checkEpisodeEnd, isEpisodeEnded, showEpisodeDawnCard };

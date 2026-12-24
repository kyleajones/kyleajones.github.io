import { db, auth } from './firebase-config.js';
import { collection, getDocs, query, where, doc, getDoc } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-firestore.js";
import { onAuthStateChanged } from "https://www.gstatic.com/firebasejs/12.17.1/firebase-auth.js";
import { gradePick } from './grading.js';
import { escapeHtml, initHowToPlayModal } from './ui.js';

const ESPN_SCOREBOARD_URL = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard';

// Direct client-side poll of ESPN's scoreboard endpoint -- confirmed
// CORS-open (access-control-allow-origin: *) from a browser, see
// docs/live-scoring-scheduling-plan.md. Replaces the Firestore liveScores
// mirror a 15-minute GitHub Actions cron used to keep fresh, whose
// schedule: trigger wasn't reliable enough during a ~3-hour game window.
// Mirrors espn_api.py's completed_scores() parsing (same event/competitor
// shape), plus the in-progress case via status.type.state == "in" --
// completed_scores() only ever returns finished games, since that's all
// the once-daily results.json pipeline needs.
async function fetchEspnLiveScores(week, seasonType, year) {
    const url = `${ESPN_SCOREBOARD_URL}?week=${week}&seasontype=${seasonType}&dates=${year}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`ESPN scoreboard request failed: ${response.status}`);
    const data = await response.json();

    const games = {};
    for (const event of data.events || []) {
        const competition = event.competitions[0];
        const statusType = competition.status.type;
        if (!statusType.completed && statusType.state !== 'in') continue;

        const competitors = competition.competitors;
        const away = competitors.find((c) => c.homeAway === 'away');
        const home = competitors.find((c) => c.homeAway === 'home');
        if (away?.score == null || home?.score == null) continue;

        const awayTeam = away.team.displayName;
        const homeTeam = home.team.displayName;
        const statusDetail = competition.status?.type?.shortDetail || competition.status?.type?.detail || '';
        games[event.id] = {
            away_team: awayTeam,
            home_team: homeTeam,
            scores: { [awayTeam]: Number(away.score), [homeTeam]: Number(home.score) },
            completed: statusType.completed,
            status_detail: statusDetail,
        };
    }
    return games;
}

const TEAM_ABBR = {
    'Arizona Cardinals': 'ARI',
    'Atlanta Falcons': 'ATL',
    'Baltimore Ravens': 'BAL',
    'Buffalo Bills': 'BUF',
    'Carolina Panthers': 'CAR',
    'Chicago Bears': 'CHI',
    'Cincinnati Bengals': 'CIN',
    'Cleveland Browns': 'CLE',
    'Dallas Cowboys': 'DAL',
    'Denver Broncos': 'DEN',
    'Detroit Lions': 'DET',
    'Green Bay Packers': 'GB',
    'Houston Texans': 'HOU',
    'Indianapolis Colts': 'IND',
    'Jacksonville Jaguars': 'JAX',
    'Kansas City Chiefs': 'KC',
    'Las Vegas Raiders': 'LV',
    'Los Angeles Chargers': 'LAC',
    'Los Angeles Rams': 'LAR',
    'Miami Dolphins': 'MIA',
    'Minnesota Vikings': 'MIN',
    'New England Patriots': 'NE',
    'New Orleans Saints': 'NO',
    'New York Giants': 'NYG',
    'New York Jets': 'NYJ',
    'Philadelphia Eagles': 'PHI',
    'Pittsburgh Steelers': 'PIT',
    'San Francisco 49ers': 'SF',
    'Seattle Seahawks': 'SEA',
    'Tampa Bay Buccaneers': 'TB',
    'Tennessee Titans': 'TEN',
    'Washington Commanders': 'WSH',
};

function teamAbbr(fullName) {
    return TEAM_ABBR[fullName] || teamName(fullName).slice(0, 3).toUpperCase();
}

let logoMap = {};

function toDate(value) {
    return value?.toDate ? value.toDate() : new Date(value);
}

function isStarted(commenceTime) {
    return toDate(commenceTime) <= new Date();
}

function formatCommence(commenceTime) {
    return toDate(commenceTime).toLocaleString('en-US', {
        weekday: 'short', hour: 'numeric', minute: '2-digit'
    });
}

// Drops the city from a full team name (e.g. "Los Angeles Rams" -> "Rams")
// for compact display -- every NFL mascot name is a single word, so the
// last word is always the right answer, with no team-name data file needed.
function teamName(fullName) {
    return fullName.split(' ').pop();
}

let currentUser = null;
let currentWeekInfo = null;
let resultsData = {};

// Guards against a slow/stale async renderWeek (or live tick) painting the
// DOM after the user has since switched to a different week -- checked
// after every await, before anything gets rendered from that call.
let activeRenderWeek = null;

// Set after a full renderWeek() completes, so the periodic live tick below
// can cheaply re-render the same games/players without re-running the
// matchups/weeklyPicks/own-picks queries that don't change minute to
// minute.
let liveTickState = null;
let liveRefreshTimer = null;
const LIVE_REFRESH_MS = 60000;

function stopLiveRefresh() {
    if (liveRefreshTimer) {
        clearInterval(liveRefreshTimer);
        liveRefreshTimer = null;
    }
}

function weekHasLiveGame(games) {
    return games.some((game) => resultsData[game.id]?.completed === false);
}

// Merges live ESPN games into resultsData, but never lets a stale "still
// in progress" live snapshot regress a game that's already resolved to a
// final result (from results.json, or from an earlier tick that already
// saw it complete) -- guards against a mid-poll ESPN hiccup reporting one
// of this week's games as unfinished after it already wrapped up.
function applyLiveOverlay(liveGames) {
    for (const [gameId, liveGame] of Object.entries(liveGames)) {
        const existing = resultsData[gameId];
        if (existing && existing.completed !== false) continue;
        resultsData[gameId] = liveGame;
    }
}

async function liveTick() {
    if (!liveTickState) return;
    const { week, games, players } = liveTickState;

    let liveGames;
    try {
        liveGames = await fetchEspnLiveScores(week, currentWeekInfo.season_type, currentWeekInfo.year);
    } catch (error) {
        console.error('Error refreshing live scores: ', error);
        return;
    }
    if (activeRenderWeek !== week) return; // user switched weeks while this was in flight

    applyLiveOverlay(liveGames);
    renderBanner(games);
    renderTable(games, players);

    if (!weekHasLiveGame(games)) stopLiveRefresh();
}

function formatClockDetail(detail) {
    if (!detail) return 'In Progress';
    const match = detail.match(/^(.+?)\s*-\s*(.+)$/);
    if (match) return `${match[2]} • ${match[1]}`;
    return detail;
}

function formatSpreadLabel(game) {
    const awayLine = game.awayLine;
    const homeLine = game.homeLine;
    if (awayLine === 'PK' || homeLine === 'PK') return 'PK';

    const awayNum = parseFloat(awayLine);
    const homeNum = parseFloat(homeLine);
    if (Number.isFinite(awayNum) && awayNum < 0) return `${teamAbbr(game.away)} ${awayLine}`;
    if (Number.isFinite(homeNum) && homeNum < 0) return `${teamAbbr(game.home)} ${homeLine}`;
    if (Number.isFinite(awayNum)) return `${teamAbbr(game.away)} ${awayLine}`;
    return '';
}

function getCoveredLabel(game, result) {
    if (!game.awayLine || game.awayLine === 'N/A') return '';
    const outcome = gradePick(`${game.away}|${game.awayLine}`, 'Spread', result);
    if (outcome === 'WIN') return `${teamAbbr(game.away)} Covered`;
    if (outcome === 'LOSS') return `${teamAbbr(game.home)} Covered`;
    if (outcome === 'PUSH') return 'Push';
    return '';
}

function renderTeamRow(fullName, score, isLeader, isTrailing, hasScore, isLive) {
    const logoUrl = logoMap[fullName];
    const logoHtml = logoUrl
        ? `<img class="sb-team-logo" src="${escapeHtml(logoUrl)}" alt="" loading="lazy">`
        : '';

    const nameClass = isTrailing ? 'sb-team-name sb-muted' : 'sb-team-name';
    let scoreClass = 'sb-score sb-muted';
    if (hasScore) {
        if (isLive && isLeader) {
            scoreClass = 'sb-score sb-score-live';
        } else if (isTrailing) {
            scoreClass = 'sb-score sb-muted';
        } else {
            scoreClass = 'sb-score';
        }
    }

    return `
        <div class="sb-team-row">
            <div class="sb-team-info">
                ${logoHtml}
                <span class="${nameClass}">${escapeHtml(teamName(fullName))}</span>
            </div>
            <span class="${scoreClass}">${hasScore ? score : '—'}</span>
        </div>
    `;
}

function renderBanner(games) {
    const bannerContainer = document.getElementById('week-banner');
    if (games.length === 0) {
        bannerContainer.innerHTML = `<div style="text-align: center; padding: 40px; color: var(--color-text-muted);">No games found for this week.</div>`;
        return;
    }

    let html = '<div class="week-banner">';
    games.forEach((game) => {
        const result = resultsData[game.id];
        const hasScore = Boolean(result && result.scores?.[result.away_team] !== undefined && result.scores?.[result.home_team] !== undefined);
        const awayScore = hasScore ? result.scores[result.away_team] : null;
        const homeScore = hasScore ? result.scores[result.home_team] : null;
        const isLive = hasScore && result.completed === false;
        const isFinal = hasScore && result.completed !== false;
        const isPendingLive = !hasScore && isStarted(game.commenceTime);

        const awayLeads = hasScore && awayScore > homeScore;
        const homeLeads = hasScore && homeScore > awayScore;

        let headerHtml;
        if (isLive) {
            const clock = formatClockDetail(result.status_detail);
            headerHtml = `
                <span class="sb-live-badge"><span class="sb-live-dot"></span>LIVE</span>
                <span class="sb-status-text sb-status-clock">${escapeHtml(clock)}</span>
            `;
        } else if (isFinal) {
            const covered = getCoveredLabel(game, result);
            const coveredHtml = covered
                ? `<span class="sb-covered${covered === 'Push' ? ' sb-covered-push' : ''}">${escapeHtml(covered)}</span>`
                : '';
            headerHtml = `
                <span class="sb-status-final">Final</span>
                ${coveredHtml}
            `;
        } else if (isPendingLive) {
            headerHtml = `
                <span class="sb-live-badge"><span class="sb-live-dot"></span>LIVE</span>
                <span class="sb-status-text">In Progress</span>
            `;
        } else {
            headerHtml = `
                <span class="sb-status-text">${escapeHtml(formatCommence(game.commenceTime))}</span>
                <span class="sb-status-text">Upcoming</span>
            `;
        }

        const spreadLabel = formatSpreadLabel(game);
        const hasOU = game.overUnder && game.overUnder !== 'N/A';
        let footerHtml = '';
        if (spreadLabel || hasOU) {
            const total = hasScore ? awayScore + homeScore : null;
            const ouHtml = hasOU
                ? `O/U ${escapeHtml(game.overUnder)}${total !== null ? ` <span class="sb-total-val">(${total})</span>` : ''}`
                : '';
            footerHtml = `
                <div class="sb-footer">
                    <span>${escapeHtml(spreadLabel)}</span>
                    <span>${ouHtml}</span>
                </div>
            `;
        }

        const cardClass = (isLive || isPendingLive) ? 'banner-game sb-card-live' : 'banner-game';
        html += `
            <div class="${cardClass}">
                <div class="sb-header">${headerHtml}</div>
                <div class="sb-body">
                    ${renderTeamRow(game.away, awayScore, awayLeads, homeLeads, hasScore, isLive)}
                    ${renderTeamRow(game.home, homeScore, homeLeads, awayLeads, hasScore, isLive)}
                </div>
                ${footerHtml}
            </div>
        `;
    });
    html += '</div>';
    bannerContainer.innerHTML = html;
}

function renderBadge(pickValue, pickType, gameId, isLocked = false) {
    if (!pickValue) {
        return '';
    }

    const [selection, lineStr] = pickValue.split('|');
    const gameResult = resultsData[gameId];
    const status = gradePick(pickValue, pickType, gameResult);
    const statusClass = { WIN: 'win', LOSS: 'loss', PUSH: 'tie', PENDING: 'pending' }[status] || 'pending';
    const label = pickType === 'Spread' ? teamName(selection) : `${selection} ${lineStr}`;
    const isLive = gameResult?.completed === false && status !== 'PENDING';

    // The lock marker is a plain text glyph rather than an <img>, so it
    // needs no asset and can't fail to load. Kept inside the badge so it
    // travels with the pick it belongs to.
    const lockMark = isLocked ? '<span class="pick-badge-lock" aria-hidden="true">🔒</span>' : '';
    const titleParts = [pickType];
    if (isLocked) titleParts.push('Lock of the Week');
    if (isLive) titleParts.push('live, not final');

    return `<span class="pick-badge pick-badge-${statusClass}${isLive ? ' pick-badge-live' : ''}${isLocked ? ' pick-badge-locked' : ''}" title="${escapeHtml(titleParts.join(' — '))}">${lockMark}${escapeHtml(label)}</span>`;
}

// A player's W-L-T for one week, computed from the same gradePick() the
// badges above use, so the summary can never disagree with the cells it
// sits under. PENDING picks (game not started, or no result yet) simply
// don't count toward any column, which is what makes this tick upward
// naturally as games finalize.
//
// Deliberately counts only picks present in `player.picks` -- for other
// players that's the redacted set, so an opponent's record reflects only
// their already-revealed picks rather than hinting at how many more they
// have pending.
function weekRecord(player, games) {
    const picks = player.picks || {};
    let w = 0, l = 0, t = 0;

    games.forEach((game) => {
        const candidates = [
            [picks[`spread_${game.id}`], 'Spread'],
            [picks[`ou_${game.id}`], 'Over/Under'],
        ];
        candidates.forEach(([pickValue, pickType]) => {
            if (!pickValue) return;
            const status = gradePick(pickValue, pickType, resultsData[game.id]);
            if (status === 'WIN') w++;
            else if (status === 'LOSS') l++;
            else if (status === 'PUSH') t++;
        });
    });

    return { w, l, t };
}

function renderTable(games, players) {
    const tableContainer = document.getElementById('picks-table-container');
    const playerEntries = Object.entries(players)
        .sort((a, b) => (a[1].username || '').localeCompare(b[1].username || ''));

    if (playerEntries.length === 0) {
        tableContainer.innerHTML = `<div style="text-align: center; padding: 40px; color: var(--color-text-muted);">No picks submitted yet for this week.</div>`;
        return;
    }

    let html = '<div class="picks-table-scroll"><table class="picks-table"><thead><tr><th>Player</th>';
    games.forEach((game) => {
        html += `<th>${escapeHtml(teamName(game.away))}<br>@ ${escapeHtml(teamName(game.home))}</th>`;
    });
    html += '</tr></thead><tbody>';

    playerEntries.forEach(([uid, player]) => {
        const isSelf = currentUser && uid === currentUser.uid;
        const lockedPick = player.lockedPick || null;
        const { w, l, t } = weekRecord(player, games);
        const hasGraded = w + l + t > 0;

        html += `<tr class="${isSelf ? 'picks-row-self' : ''}">`;
        html += `
            <td class="picks-row-name">
                <span class="picks-row-player">${escapeHtml(player.username || 'Anonymous')}${isSelf ? ' (You)' : ''}</span>
                ${hasGraded ? `<span class="picks-row-record">${w}-${l}-${t}</span>` : ''}
            </td>
        `;
        games.forEach((game) => {
            const picks = player.picks || {};
            const spreadKey = `spread_${game.id}`;
            const ouKey = `ou_${game.id}`;
            html += `
                <td>
                    <div class="pick-cell">
                        ${renderBadge(picks[spreadKey], 'Spread', game.id, lockedPick === spreadKey)}
                        ${renderBadge(picks[ouKey], 'Over/Under', game.id, lockedPick === ouKey)}
                    </div>
                </td>
            `;
        });
        html += '</tr>';
    });

    html += '</tbody></table></div>';
    tableContainer.innerHTML = html;
}

async function renderWeek(week) {
    activeRenderWeek = week;
    stopLiveRefresh();
    liveTickState = null;

    const year = currentWeekInfo.year;
    const weekStr = `week${week}`;
    const yearStr = String(year);

    const bannerContainer = document.getElementById('week-banner');
    const tableContainer = document.getElementById('picks-table-container');
    bannerContainer.innerHTML = `<div style="text-align: center; padding: 40px; color: var(--color-text-muted);">Loading Week ${week}...</div>`;
    tableContainer.innerHTML = '';

    try {
        const [matchupsSnap, boardSnap] = await Promise.all([
            getDocs(query(collection(db, 'matchups'), where('weekStr', '==', weekStr), where('yearStr', '==', yearStr))),
            getDoc(doc(db, 'weeklyPicks', `${yearStr}_${weekStr}`)),
        ]);
        if (activeRenderWeek !== week) return; // user switched weeks while this was in flight

        const games = [];
        matchupsSnap.forEach((snap) => games.push({ id: snap.id, ...snap.data() }));
        games.sort((a, b) => toDate(a.commenceTime) - toDate(b.commenceTime));

        const board = boardSnap.exists() ? boardSnap.data() : { players: {} };
        const players = { ...(board.players || {}) };

        // Overlay live ESPN scores on top of the once-daily results.json
        // snapshot -- fetched directly, not via a cron-fed mirror, so
        // there's no schedule to be delayed. A failure here (network
        // blip, ESPN hiccup) just means this render falls back to
        // whatever results.json already had; it shouldn't break the rest
        // of the week from loading.
        const liveGames = await fetchEspnLiveScores(week, currentWeekInfo.season_type, year).catch((error) => {
            console.error('Error fetching live scores: ', error);
            return {};
        });
        if (activeRenderWeek !== week) return;
        applyLiveOverlay(liveGames);

        // Always show the logged-in user their own picks in full, even for
        // games that haven't started -- the weeklyPicks mirror redacts
        // those, so overlay directly from their own doc (already readable
        // by them per firestore.rules). Their own lockedPick comes from
        // here too, unredacted: revealed_lock() in update_weekly_picks.py
        // withholds it from the mirror until kickoff, which is right for
        // rivals but would hide a player's own lock from them.
        if (currentUser) {
            const ownSnap = await getDoc(doc(db, 'picks', `${currentUser.uid}_week${week}_${year}`));
            if (activeRenderWeek !== week) return;
            if (ownSnap.exists()) {
                const own = ownSnap.data();
                players[currentUser.uid] = {
                    username: own.username,
                    picks: own.picks || {},
                    lockedPick: own.lockedPick || null,
                };
            }
        }

        renderBanner(games);
        renderTable(games, players);

        // Only keep polling while this week actually has a game in
        // progress -- an old, fully-final week (or a live week once every
        // game ends) stops re-fetching on its own instead of ticking
        // forever for no reason.
        liveTickState = { week, yearStr, weekStr, games, players };
        if (weekHasLiveGame(games)) {
            liveRefreshTimer = setInterval(liveTick, LIVE_REFRESH_MS);
        }
    } catch (error) {
        if (activeRenderWeek !== week) return; // don't clobber a newer, valid view with a stale error
        console.error('Error loading week board: ', error);
        bannerContainer.innerHTML = `<div style="text-align: center; color: var(--color-loss); padding: 40px;">Error loading this week.</div>`;
    }
}

document.addEventListener('DOMContentLoaded', async () => {
    const weekSelect = document.getElementById('week-select');

    // Wired up before the data fetches below, which can bail out early via
    // `return` -- the Rules tab used to go dead on any page where
    // current_week.json failed to load, since this was the last thing in
    // the handler.
    initHowToPlayModal();

    onAuthStateChanged(auth, (user) => {
        currentUser = user;
        if (weekSelect.value) renderWeek(parseInt(weekSelect.value, 10));
    });

    try {
        const [currentWeekRes, resultsRes, logosRes] = await Promise.all([
            fetch('current_week.json'),
            fetch('results.json').catch(() => ({ ok: false })),
            fetch('logos.json').catch(() => ({ ok: false })),
        ]);
        currentWeekInfo = await currentWeekRes.json();
        resultsData = resultsRes.ok ? await resultsRes.json() : {};
        logoMap = logosRes.ok ? await logosRes.json() : {};
    } catch (error) {
        console.error('Error loading current week info: ', error);
        document.getElementById('week-banner').innerHTML = `<div style="text-align: center; color: var(--color-loss); padding: 40px;">Unable to load this week's games.</div>`;
        return;
    }

    const currentWeek = currentWeekInfo.week;
    for (let w = currentWeek; w >= 1; w--) {
        const opt = document.createElement('option');
        opt.value = w;
        opt.textContent = `Week ${w}`;
        weekSelect.appendChild(opt);
    }
    weekSelect.value = currentWeek;
    weekSelect.addEventListener('change', () => renderWeek(parseInt(weekSelect.value, 10)));

    await renderWeek(currentWeek);
});

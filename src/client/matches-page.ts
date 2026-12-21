import { isValidScenario, SCENARIOS } from '../shared/map-data';
import { byId, clearHTML, el } from './dom';

interface CompletedMatchRow {
  gameId: string;
  roomCode: string;
  scenario: string;
  winner: number | null;
  winnerUsername?: string | null;
  loserUsername?: string | null;
  playerAUsername?: string | null;
  playerBUsername?: string | null;
  winReason?: string | null;
  coached?: boolean;
  officialBotMatch?: boolean;
  turns: number;
  completedAt: number;
}

interface LiveMatchRow {
  code: string;
  scenario: string;
  startedAt: number;
}

interface MatchesPageResponse {
  matches: CompletedMatchRow[];
  nextBefore: number | null;
}

const getScenarioLabel = (scenario: string): string =>
  isValidScenario(scenario) ? SCENARIOS[scenario].name : scenario;

const track = (event: string, props: Record<string, unknown> = {}): void => {
  fetch('/telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, ...props }),
    keepalive: true,
  }).catch(() => {});
};

const formatDate = (ms: number): string => {
  const d = new Date(ms);
  const diff = Date.now() - ms;
  const oneDay = 86_400_000;

  if (diff < oneDay) {
    return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  if (diff < 7 * oneDay) {
    return d.toLocaleDateString([], {
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
    });
  }
  return d.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
};

const formatElapsed = (startedAt: number): string => {
  const seconds = Math.floor((Date.now() - startedAt) / 1000);
  if (seconds < 60) return 'Just started';
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m ago`;
};

const renderParticipantName = (
  name: string | null | undefined,
): HTMLElement | null =>
  name
    ? el('span', { class: 'participant-name', title: name, text: name })
    : null;

const isOfficialBotCallsign = (name: string | null | undefined): boolean =>
  name === 'Official Bot';

const renderOutcomeCell = (match: CompletedMatchRow): HTMLElement => {
  const hasWinner = match.winner === 0 || match.winner === 1;
  const winnerFallback =
    match.winner === 0 ? 'Player 1' : match.winner === 1 ? 'Player 2' : 'Draw';
  const loserFallback =
    match.winner === 0 ? 'Player 2' : match.winner === 1 ? 'Player 1' : null;
  const winnerLabel = match.winnerUsername || winnerFallback;
  const loserLabel = match.loserUsername || loserFallback;
  const outcomeClass = hasWinner
    ? `outcome-p${(match.winner as number) + 1}`
    : 'outcome-draw';
  const namedClass = match.winnerUsername ? ' outcome-named' : '';
  const winnerTitle = hasWinner ? `Winner: ${winnerLabel}` : 'Draw';

  const mainEl = el('div', { class: 'outcome-main' });
  if (hasWinner) {
    mainEl.appendChild(
      el('span', {
        class: `outcome-winner ${outcomeClass}${namedClass}`,
        title: winnerTitle,
        text: winnerLabel,
      }),
    );
    mainEl.appendChild(el('span', { class: 'outcome-label', text: 'def.' }));
    const loserEl = renderParticipantName(loserLabel);
    if (loserEl) mainEl.appendChild(loserEl);
  } else {
    mainEl.appendChild(
      el('span', { class: 'outcome-winner outcome-draw', text: 'Draw' }),
    );
    const playerA = renderParticipantName(match.playerAUsername);
    const playerB = renderParticipantName(match.playerBUsername);
    if (playerA) mainEl.appendChild(playerA);
    if (playerA && playerB) {
      mainEl.appendChild(el('span', { class: 'participant-vs', text: 'vs' }));
    }
    if (playerB) mainEl.appendChild(playerB);
  }

  const cell = el('td', { class: 'outcome-cell' }, mainEl);
  const noteChildren: HTMLElement[] = [];
  if (match.winReason) {
    noteChildren.push(
      el('span', { class: 'win-reason', text: match.winReason }),
    );
  }
  if (match.coached) {
    noteChildren.push(
      el('span', {
        class: 'coached-badge',
        title: 'This match used coaching hints',
        text: 'Coached',
      }),
    );
  }
  const officialBotVisible = [
    winnerLabel,
    loserLabel,
    match.playerAUsername,
    match.playerBUsername,
  ].some(isOfficialBotCallsign);
  if (match.officialBotMatch && !officialBotVisible) {
    noteChildren.push(
      el('span', {
        class: 'official-bot-badge',
        title:
          'This match was played against the platform-operated Official Bot',
        text: 'Official Bot',
      }),
    );
  }

  if (noteChildren.length > 0) {
    cell.appendChild(el('div', { class: 'outcome-notes' }, ...noteChildren));
  }

  return cell;
};

const renderMatchRow = (match: CompletedMatchRow): HTMLElement => {
  const scenarioName = getScenarioLabel(match.scenario);
  const replayUrl = `/?code=${encodeURIComponent(match.roomCode)}&archivedReplay=${encodeURIComponent(match.gameId)}`;
  const absoluteReplayUrl = new URL(
    replayUrl,
    window.location.origin,
  ).toString();

  const replayLink = el('a', {
    class: 'replay-link',
    title: `Watch ${match.gameId}`,
    text: 'Replay →',
  });
  replayLink.setAttribute('href', replayUrl);

  const copyBtn = el('button', {
    class: 'replay-copy-btn',
    data: { replayUrl: absoluteReplayUrl },
    text: 'Copy',
  });
  copyBtn.setAttribute('type', 'button');
  copyBtn.setAttribute('aria-label', `Copy replay link for ${match.gameId}`);

  return el(
    'tr',
    undefined,
    el(
      'td',
      undefined,
      el('span', { class: 'scenario-name', text: scenarioName }),
      el('span', { class: 'game-id', text: match.gameId }),
    ),
    renderOutcomeCell(match),
    el('td', { class: 'turns-cell', text: String(match.turns) }),
    el('td', {
      class: 'date-cell hide-mobile',
      title: new Date(match.completedAt).toISOString(),
      text: formatDate(match.completedAt),
    }),
    el(
      'td',
      { class: 'actions-cell' },
      el('span', { class: 'replay-actions' }, replayLink, copyBtn),
    ),
  );
};

const renderLiveCard = (match: LiveMatchRow): HTMLElement => {
  const scenarioName = getScenarioLabel(match.scenario);
  const spectateUrl = `/?code=${encodeURIComponent(match.code)}&viewer=spectator`;
  const watchLink = el('a', {
    class: 'live-card-watch',
    text: 'Watch live →',
  });
  watchLink.setAttribute('href', spectateUrl);

  return el(
    'div',
    { class: 'live-card' },
    el('span', { class: 'live-card-scenario', text: scenarioName }),
    el('span', {
      class: 'live-card-elapsed',
      text: `Started ${formatElapsed(match.startedAt)}`,
    }),
    watchLink,
  );
};

const initMatchesPage = (): void => {
  const loadingEl = byId('loading');
  const errorEl = byId('error');
  const emptyEl = byId('empty');
  const tableEl = byId('matches');
  const bodyEl = byId('matches-body');
  const loadMoreBtn = byId<HTMLButtonElement>('loadMore');
  const liveSectionEl = byId('liveSection');
  const liveGridEl = byId('liveGrid');

  let trackedView = false;
  let nextBefore: number | null = null;
  let loading = false;

  const fetchPage = async (
    before: number | null,
  ): Promise<MatchesPageResponse> => {
    const params = new URLSearchParams();
    params.set('limit', '50');
    if (before) params.set('before', String(before));
    const res = await fetch(`/api/matches?${params.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as MatchesPageResponse;
  };

  const appendMatches = (matches: CompletedMatchRow[]): void => {
    for (const match of matches) {
      bodyEl.appendChild(renderMatchRow(match));
    }
  };

  const loadMore = async (): Promise<void> => {
    if (loading) return;
    loading = true;
    loadMoreBtn.disabled = true;
    try {
      const data = await fetchPage(nextBefore);
      appendMatches(data.matches);
      nextBefore = data.nextBefore;
      if (!nextBefore) {
        loadMoreBtn.classList.add('hidden');
      }
    } catch (err) {
      console.error('[matches] load more failed', err);
    } finally {
      loading = false;
      loadMoreBtn.disabled = false;
    }
  };

  const initialLoad = async (): Promise<void> => {
    try {
      const data = await fetchPage(null);
      if (data.matches.length === 0) {
        loadingEl.classList.add('hidden');
        emptyEl.classList.remove('hidden');
        return;
      }
      appendMatches(data.matches);
      nextBefore = data.nextBefore;
      loadingEl.classList.add('hidden');
      tableEl.classList.remove('hidden');
      if (!trackedView) {
        trackedView = true;
        track('matches_list_viewed', {
          entries: data.matches.length,
          hasMore: Boolean(data.nextBefore),
        });
      }
      if (nextBefore) {
        loadMoreBtn.classList.remove('hidden');
      }
    } catch (err) {
      console.error('[matches] initial load failed', err);
      loadingEl.classList.add('hidden');
      errorEl.classList.remove('hidden');
    }
  };

  const pollLive = async (): Promise<void> => {
    try {
      const res = await fetch('/api/matches?status=live');
      const matches: LiveMatchRow[] = res.ok
        ? (((await res.json()) as { matches?: LiveMatchRow[] }).matches ?? [])
        : [];
      if (matches.length === 0) {
        liveSectionEl.classList.add('hidden');
        return;
      }
      clearHTML(liveGridEl);
      for (const match of matches) {
        liveGridEl.appendChild(renderLiveCard(match));
      }
      liveSectionEl.classList.remove('hidden');
    } catch {
      liveSectionEl.classList.add('hidden');
    }
  };

  loadMoreBtn.addEventListener('click', () => {
    void loadMore();
  });

  bodyEl.addEventListener('click', (event) => {
    const target = event.target as HTMLElement | null;
    const button = target?.closest<HTMLButtonElement>('.replay-copy-btn');
    if (!button) return;
    const replayUrl = button.dataset.replayUrl;
    if (!replayUrl || !navigator.clipboard) return;

    navigator.clipboard
      .writeText(replayUrl)
      .then(() => {
        button.textContent = 'Copied';
      })
      .catch(() => {
        button.textContent = 'Failed';
      })
      .finally(() => {
        window.setTimeout(() => {
          button.textContent = 'Copy';
        }, 1800);
      });
  });

  void Promise.all([initialLoad(), pollLive()]);
  window.setInterval(() => {
    void pollLive();
  }, 15_000);
};

initMatchesPage();

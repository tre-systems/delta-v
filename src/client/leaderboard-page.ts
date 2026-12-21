import { byId, clearHTML, el } from './dom';

interface LeaderboardRow {
  username: string;
  isAgent?: boolean;
  isOfficialBot?: boolean;
  provisional?: boolean;
  rating: number;
  rd: number;
  gamesPlayed: number;
}

interface LeaderboardResponse {
  entries: LeaderboardRow[];
}

const track = (event: string, props: Record<string, unknown> = {}): void => {
  fetch('/telemetry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event, ...props }),
    keepalive: true,
  }).catch(() => {});
};

const renderRow = (entry: LeaderboardRow, rank: number): HTMLElement => {
  const userCell = el('td', { class: 'username-cell' }, entry.username);

  const appendBadge = (cls: string, title: string, label: string): void => {
    userCell.appendChild(document.createTextNode(' '));
    userCell.appendChild(el('span', { class: cls, title, text: label }));
  };

  if (entry.isOfficialBot) {
    if (entry.username !== 'Official Bot') {
      appendBadge(
        'official-bot-badge',
        'Platform-operated Official Bot',
        'Official Bot',
      );
    } else {
      appendBadge(
        'official-bot-badge',
        'Platform-operated Official Bot',
        'House Bot',
      );
    }
  } else if (entry.isAgent) {
    appendBadge('agent-badge', 'Agent player', 'Agent');
  }
  if (entry.provisional) {
    appendBadge('prov-badge', 'Rating not yet stable', 'Prov.');
  }

  return el(
    'tr',
    undefined,
    el('td', { class: 'rank-cell', text: String(rank) }),
    userCell,
    el('td', { class: 'rating-cell', text: String(entry.rating) }),
    el('td', { class: 'rd-cell hide-mobile', text: `±${entry.rd}` }),
    el('td', {
      class: 'games-cell hide-mobile',
      text: String(entry.gamesPlayed),
    }),
  );
};

const initLeaderboardPage = (): void => {
  const loadingEl = byId('loading');
  const errorEl = byId('error');
  const emptyEl = byId('empty');
  const boardEl = byId('board');
  const bodyEl = byId('board-body');
  const toggleEl = byId<HTMLInputElement>('includeProvisional');

  let trackedView = false;
  let hasInitialLoaded = false;

  const fetchBoard = async (
    includeProvisional: boolean,
  ): Promise<LeaderboardResponse> => {
    const params = new URLSearchParams();
    if (includeProvisional) params.set('includeProvisional', 'true');
    const res = await fetch(`/api/leaderboard?${params.toString()}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as LeaderboardResponse;
  };

  const render = (entries: LeaderboardRow[]): void => {
    loadingEl.classList.add('hidden');
    errorEl.classList.add('hidden');
    if (entries.length === 0) {
      emptyEl.classList.remove('hidden');
      boardEl.classList.add('hidden');
      return;
    }
    emptyEl.classList.add('hidden');
    clearHTML(bodyEl);
    for (let i = 0; i < entries.length; i++) {
      bodyEl.appendChild(renderRow(entries[i], i + 1));
    }
    boardEl.classList.remove('hidden');
  };

  const load = async (): Promise<void> => {
    loadingEl.classList.remove('hidden');
    errorEl.classList.add('hidden');
    emptyEl.classList.add('hidden');
    boardEl.classList.add('hidden');
    try {
      let data = await fetchBoard(toggleEl.checked);
      // On first load, auto-reveal provisional rows if ranked-only is empty.
      if (!hasInitialLoaded && !toggleEl.checked && data.entries.length === 0) {
        const provisionalData = await fetchBoard(true);
        if (provisionalData.entries.length > 0) {
          toggleEl.checked = true;
          data = provisionalData;
        }
      }
      hasInitialLoaded = true;
      render(data.entries);
      if (!trackedView) {
        trackedView = true;
        track('leaderboard_viewed', {
          includeProvisional: toggleEl.checked,
          entries: data.entries.length,
        });
      }
    } catch (err) {
      console.error('[leaderboard] load failed', err);
      loadingEl.classList.add('hidden');
      errorEl.classList.remove('hidden');
    }
  };

  toggleEl.addEventListener('change', () => {
    void load();
  });
  void load();
};

initLeaderboardPage();

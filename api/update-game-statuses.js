const supabase = require('../lib/supabase');
const { Redis } = require('@upstash/redis');

const redis = Redis.fromEnv();

function getGameObservationKey(gameKey) {
  return `game_observation:${gameKey}`;
}

function getCompletedGamePersistedKey(gameKey) {
  return `completed_game_persisted:${gameKey}`;
}

function getCompletedGamesCacheKey(sport) {
  return `completed_games_cache:${sport}`;
}

function getCompletedGamesCacheVersionKey(sport) {
  return `completed_games_cache_version:${sport}`;
}

function getCompletedGamesPendingInvalidationKey(sport) {
  return `completed_games_pending_invalidation:${sport}`;
}

async function invalidateCompletedGamesCache(
  sport,
  invalidationToken
) {
  await redis.eval(
    `
      redis.call('INCR', KEYS[2])
      redis.call('DEL', KEYS[1])

      redis.call('SREM', KEYS[3], ARGV[1])

      return 1
    `,
    [
      getCompletedGamesCacheKey(sport),
      getCompletedGamesCacheVersionKey(sport),
      getCompletedGamesPendingInvalidationKey(sport)
    ],
    [invalidationToken]
  );
}

function getCurrentEspnStatusKey(sport) {
  return `current_espn_status:${sport}`;
}

function getOddsSnapshotScheduleKey() {
  return 'odds_snapshot_schedule';
}

async function wakeOddsSnapshotSport(
  sport,
  wakeAt
) {
  await redis.eval(
    `
      local raw =
        redis.call('GET', KEYS[1])

      local schedule = {}

      if raw then
        schedule = cjson.decode(raw)
      end

      schedule[ARGV[1]] =
        tonumber(ARGV[2])

      redis.call(
        'SET',
        KEYS[1],
        cjson.encode(schedule)
      )

      return 1
    `,
    [getOddsSnapshotScheduleKey()],
    [sport, String(wakeAt)]
  );

  console.log(
    'ODDS SNAPSHOT SCHEDULE WOKEN:',
    {
      sport,
      wakeAt
    }
  );
}

const sportMap = {
  baseball_mlb: {
    group: 'baseball',
    league: 'mlb'
  },
  basketball_wnba: {
    group: 'basketball',
    league: 'wnba'
  },
    basketball_nba: {
    group: 'basketball',
    league: 'nba'
  },
  basketball_ncaab: {
    group: 'basketball',
    league: 'mens-college-basketball'
  },
  basketball_wncaab: {
    group: 'basketball',
    league: 'womens-college-basketball'
  },
  soccer_usa_mls: {
    group: 'soccer',
    league: 'usa.1'
  },
  americanfootball_nfl: {
    group: 'football',
    league: 'nfl'
  },
  americanfootball_ncaaf: {
    group: 'football',
    league: 'college-football'
  }
  
};

const defaultSports = [
  'baseball_mlb',
  'basketball_wnba',
  'basketball_nba',
  'basketball_ncaab',
  'basketball_wncaab',
  'soccer_usa_mls',
  'americanfootball_nfl',
  'americanfootball_ncaaf'
];

const GAME_STATUS_POLLING = {
  live: 2 * 60 * 1000,
  nearGame: 10 * 60 * 1000,
  gameDay: 30 * 60 * 1000,
  idle: 4 * 60 * 60 * 1000
};

const GAME_STATUS_SCHEDULE_STALE_MS =
  24 * 60 * 60 * 1000;

function getRequestedSports(req) {
  const requestedSport = String(
    req.query.sport || ''
  ).trim();

  if (!requestedSport) {
    return defaultSports;
  }

  if (!sportMap[requestedSport]) {
    return null;
  }

  return [requestedSport];
}

function getGameStatusScheduleKey() {
  return 'game_status_schedule';
}

async function getGameStatusSchedule() {
  const schedule =
    await redis.get(
      getGameStatusScheduleKey()
    );

  return schedule || {};
}

async function setGameStatusSchedule(schedule) {
  await redis.set(
    getGameStatusScheduleKey(),
    schedule
  );
}

function getDueGameStatusSports(
  sports,
  schedule,
  now = Date.now()
) {
  return sports.filter(sport => {
    const nextDueAt =
      Number(schedule?.[sport] || 0);

    return (
      !Number.isFinite(nextDueAt) ||
      nextDueAt <= 0 ||
      nextDueAt <= now ||
      nextDueAt > now +
        GAME_STATUS_SCHEDULE_STALE_MS
    );
  });
}

function isCompletedGame(game) {
  const state = String(
    game.statusState || ''
  ).toLowerCase();

  const name = String(
    game.statusName || ''
  ).toUpperCase();

  const description = String(
    game.statusDescription || ''
  ).toLowerCase();

  const isPostponed =
    name.includes('POSTPONED') ||
    description.includes('postponed');

  const isCanceled =
    name.includes('CANCELED') ||
    name.includes('CANCELLED') ||
    description.includes('canceled') ||
    description.includes('cancelled');

  const isFinal =
  game.completed === true &&
  (
    state === 'post' ||
    name.includes('FINAL') ||
    name.includes('FULL_TIME') ||
    description.includes('final') ||
    description.includes('full time')
  );

  return isFinal && !isPostponed && !isCanceled;
}

async function upsertCompletedGames(
  completedGames,
  sport,
  observationMap
) {
  if (
    !Array.isArray(completedGames) ||
    completedGames.length === 0
  ) {
    return;
  }
  
  const validCompletedGames =
  completedGames.filter(
    game => Boolean(game.gameKey)
  );

const completedGameKeys =
  validCompletedGames.map(
    game => game.gameKey
  );

if (completedGameKeys.length === 0) {
  return;
}

const persistedKeys = completedGameKeys.map(
  gameKey =>
    getCompletedGamePersistedKey(gameKey)
);

const persistedResults =
  await redis.mget(...persistedKeys);

const gamesNeedingDatabaseCheck =
  validCompletedGames.filter((game, index) => {
    const persisted =
      persistedResults[index];

    if (!persisted) {
      return true;
    }

    const awayScore = Number.isFinite(
      Number(game.awayScore)
    )
      ? Number(game.awayScore)
      : null;

    const homeScore = Number.isFinite(
      Number(game.homeScore)
    )
      ? Number(game.homeScore)
      : null;

    return (
      Number(persisted.away_score) !== awayScore ||
      Number(persisted.home_score) !== homeScore
    );
  });

if (gamesNeedingDatabaseCheck.length === 0) {
  return;
}

const databaseCheckKeys =
  gamesNeedingDatabaseCheck
    .map(game => game.gameKey)
    .filter(Boolean);

const {
  data: existingCompletedGames,
  error: existingCompletedGamesError
} = await supabase
  .from('completed_games')
  .select('game_key, away_score, home_score, completed_observed_at')
  .in('game_key', databaseCheckKeys);

if (existingCompletedGamesError) {
  throw new Error(
    `Failed to check existing completed ${sport} games: ` +
    existingCompletedGamesError.message
  );
}

const existingCompletedGameMap = new Map(
  (existingCompletedGames || []).map(game => [
    game.game_key,
    game
  ])
);

  const rows = gamesNeedingDatabaseCheck
  .filter(game => {
    if (!game.gameKey) {
      return false;
    }

    const existingGame =
      existingCompletedGameMap.get(game.gameKey);

    // This completed game has never been stored.
    if (!existingGame) {
      return true;
    }

    const awayScore = Number.isFinite(
      Number(game.awayScore)
    )
      ? Number(game.awayScore)
      : null;

    const homeScore = Number.isFinite(
      Number(game.homeScore)
    )
      ? Number(game.homeScore)
      : null;

    const existingAwayScore = Number.isFinite(
      Number(existingGame.away_score)
    )
      ? Number(existingGame.away_score)
      : null;

    const existingHomeScore = Number.isFinite(
      Number(existingGame.home_score)
    )
      ? Number(existingGame.home_score)
      : null;

    /*
     * Skip the database write when this completed game
     * is already stored with the same final score.
     *
     * If ESPN later corrects the score, allow the
     * existing UPSERT below to update the row.
     */
    return (
      awayScore !== existingAwayScore ||
      homeScore !== existingHomeScore
    );
  })
  .map(game => {
    const existingGame =
      existingCompletedGameMap.get(game.gameKey);

    return {
      game_key: game.gameKey,
      sport,
      espn_game_id: game.id || null,
      away_team: game.awayTeam,
      home_team: game.homeTeam,

      away_score: Number.isFinite(
        Number(game.awayScore)
      )
        ? Number(game.awayScore)
        : null,

      home_score: Number.isFinite(
        Number(game.homeScore)
      )
        ? Number(game.homeScore)
        : null,

      espn_status: game,
      completed_observed_at:
        existingGame?.completed_observed_at ||
        observationMap?.get(game.gameKey)
          ?.completed_observed_at ||
        null,
      updated_at: new Date().toISOString()
    };
  });
	
console.log('COMPLETED GAMES WRITE CHECK:', {
  sport,
  completedGamesFound: completedGames.length,
  databaseChecks:
    gamesNeedingDatabaseCheck.length,
  rowsToWrite: rows.length
});

const rowsToWriteKeys =
  new Set(rows.map(row => row.game_key));

const alreadyCurrentGames =
  gamesNeedingDatabaseCheck.filter(
    game =>
      game.gameKey &&
      !rowsToWriteKeys.has(game.gameKey)
  );

if (alreadyCurrentGames.length > 0) {
  await Promise.all(
    alreadyCurrentGames.map(game =>
      redis.set(
        getCompletedGamePersistedKey(
          game.gameKey
        ),
        {
          away_score: Number.isFinite(
            Number(game.awayScore)
          )
            ? Number(game.awayScore)
            : null,

          home_score: Number.isFinite(
            Number(game.homeScore)
          )
            ? Number(game.homeScore)
            : null
        },
        {
          ex: 4 * 24 * 60 * 60
        }
      )
    )
  );
}

if (rows.length === 0) {
  return;
}

const invalidationToken =
  require('node:crypto').randomUUID();

await redis.eval(
  `
    redis.call('SADD', KEYS[1], ARGV[1])
    redis.call('EXPIRE', KEYS[1], 600)
    return 1
  `,
  [getCompletedGamesPendingInvalidationKey(sport)],
  [invalidationToken]
);

  const { error } = await supabase
  .from('completed_games')
  .upsert(rows, {
    onConflict: 'game_key',
    ignoreDuplicates: false
  });

if (error) {
  throw new Error(
    `Failed to store completed ${sport} games: ` +
    error.message
  );
}

try {
  await invalidateCompletedGamesCache(
    sport,
    invalidationToken
  );
} catch (error) {
  console.error(
    'COMPLETED GAMES CACHE INVALIDATION FAILED:',
    sport,
    error.message
  );
}

await Promise.all(
  gamesNeedingDatabaseCheck.map(game =>
    redis.set(
      getCompletedGamePersistedKey(
        game.gameKey
      ),
      {
        away_score: Number.isFinite(
          Number(game.awayScore)
        )
          ? Number(game.awayScore)
          : null,

        home_score: Number.isFinite(
          Number(game.homeScore)
        )
          ? Number(game.homeScore)
          : null
      },
      {
        ex: 4 * 24 * 60 * 60
      }
    )
  )
);
}

async function fetchEspnGames(requestedSport, date) {
  const espnSport = sportMap[requestedSport];

    const url =
    `https://site.api.espn.com/apis/site/v2/sports/` +
    `${espnSport.group}/${espnSport.league}/scoreboard?dates=${date}`;

  const urls =
    requestedSport === 'americanfootball_ncaaf'
      ? [url, `${url}&groups=81`]
      : requestedSport === 'basketball_wncaab' ||
        requestedSport === 'basketball_ncaab'
        ? [`${url}&groups=50&limit=500`]
        : [url];

  const responses = await Promise.all(
    urls.map(fetchUrl => fetch(fetchUrl))
  );

  for (const response of responses) {
    if (!response.ok) {
      throw new Error(
        `ESPN request failed for ${requestedSport}: ${response.status}`
      );
    }
  }

  const dataSets = await Promise.all(
    responses.map(response => response.json())
  );

  const eventMap = new Map();

  for (const dataSet of dataSets) {
    for (const event of dataSet.events || []) {
      if (event?.id) {
        eventMap.set(event.id, event);
      }
    }
  }

  const data = {
    events: Array.from(eventMap.values())
  };

  return (data.events || []).map(event => {
    const competition = event.competitions?.[0];
    const competitors = competition?.competitors || [];

    const home = competitors.find(
      competitor => competitor.homeAway === 'home'
    );

    const away = competitors.find(
      competitor => competitor.homeAway === 'away'
    );

 return {
  id: event.id,
  gameKey: event.id
    ? `espn_${event.id}`
    : null,

  name: event.name,
  date: event.date,

  awayTeam:
    away?.team?.displayName || null,

  homeTeam:
    home?.team?.displayName || null,

  awayShort:
    away?.team?.abbreviation || null,

  homeShort:
    home?.team?.abbreviation || null,

  awayScore:
    away?.score ?? null,

  homeScore:
    home?.score ?? null,

  awayLinescores: Array.isArray(away?.linescores)
    ? away.linescores.map(ls => ({
        period: ls.period ?? null,
        value: ls.value ?? null,
        displayValue:
          ls.displayValue ??
          String(ls.value ?? '')
      }))
    : [],

  homeLinescores: Array.isArray(home?.linescores)
    ? home.linescores.map(ls => ({
        period: ls.period ?? null,
        value: ls.value ?? null,
        displayValue:
          ls.displayValue ??
          String(ls.value ?? '')
      }))
    : [],

  period:
    event.status?.period ?? null,

  clock:
    event.status?.displayClock || null,

  statusName:
    event.status?.type?.name || null,

  statusState:
    event.status?.type?.state || null,

  statusDescription:
    event.status?.type?.description || null,

  statusDetail:
    event.status?.type?.detail || null,

  completed:
    event.status?.type?.completed ?? false
};
  });
}

async function processSport(requestedSport, dates) {
  const gamesByDate = await Promise.all(
    dates.map(date =>
      fetchEspnGames(requestedSport, date)
    )
  );

  const gamesByKey = new Map();

  gamesByDate
    .flat()
    .forEach(game => {
      if (game.gameKey) {
        gamesByKey.set(game.gameKey, game);
      }
    });

    const games = Array.from(
    gamesByKey.values()
  );

  await redis.set(
    getCurrentEspnStatusKey(requestedSport),
    {
      sport: requestedSport,
      updatedAt: new Date().toISOString(),
      games
    },
    {
      ex: 10 * 60
    }
  );

  const gameKeys = games
    .map(game => game.gameKey)
    .filter(Boolean);

  const observedAt = new Date().toISOString();

  const liveGames = games.filter(game => {
    const state = String(
      game.statusState || ''
    ).toLowerCase();

    return game.gameKey && state === 'in';
  });

  const hasActiveLiveGame =
    liveGames.some(game => {
        const statusText =
        `${game.statusName || ''} ` +
        `${game.statusDescription || ''} ` +
        `${game.statusDetail || ''}`;

      const normalizedStatusText =
        statusText.toLowerCase();

        return (
          !normalizedStatusText.includes('delay') &&
          !normalizedStatusText.includes('suspend') &&
          !normalizedStatusText.includes('postpon')
        );
      });

	 const hasDelayedLiveGame =
       liveGames.some(game => {
         const statusText =
           `${game.statusDescription || ''} ` +
           `${game.statusDetail || ''}`;

         return statusText
           .toLowerCase()
           .includes('delay');
       });

	const hasSuspendedLiveGame =
      liveGames.some(game => {
        const statusText =
        `${game.statusName || ''} ` +
        `${game.statusDescription || ''} ` +
        `${game.statusDetail || ''}`;

      return statusText
        .toLowerCase()
        .includes('suspend');
    });

	if (hasDelayedLiveGame) {
      const oddsSnapshotSchedule =
        await redis.get(
          getOddsSnapshotScheduleKey()
        );

      const scheduledAt = Number(
        oddsSnapshotSchedule?.[
          requestedSport
        ] || 0
      );

      const delayedWakeAt =
        Date.now() + 5 * 60 * 1000;

      const shouldWakeOddsSnapshot =
        !Number.isFinite(scheduledAt) ||
        scheduledAt <= 0 ||
        scheduledAt > delayedWakeAt;

	    console.log(
          'ODDS SNAPSHOT DELAYED WAKE CHECK:',
          {
            sport: requestedSport,
            scheduledAt:
              scheduledAt || null,
            delayedWakeAt,
            shouldWakeOddsSnapshot
          }
        );

      if (shouldWakeOddsSnapshot) {
        await wakeOddsSnapshotSport(
          requestedSport,
          delayedWakeAt
        );
      }
    }

  if (hasSuspendedLiveGame) {
    const oddsSnapshotSchedule =
      await redis.get(
        getOddsSnapshotScheduleKey()
      );

    const scheduledAt = Number(
      oddsSnapshotSchedule?.[
        requestedSport
      ] || 0
    );

    const suspendedWakeAt =
      Date.now() + 15 * 60 * 1000;

    const shouldWakeOddsSnapshot =
      !Number.isFinite(scheduledAt) ||
      scheduledAt <= 0 ||
      scheduledAt > suspendedWakeAt;

	console.log(
      'ODDS SNAPSHOT SUSPENDED WAKE CHECK:',
      {
        sport: requestedSport,
        scheduledAt:
          scheduledAt || null,
        suspendedWakeAt,
        shouldWakeOddsSnapshot
      }
    );

    if (shouldWakeOddsSnapshot) {
      await wakeOddsSnapshotSport(
        requestedSport,
        suspendedWakeAt
      );
    }
  }

    if (hasActiveLiveGame) {
      const oddsSnapshotSchedule =
        await redis.get(
          getOddsSnapshotScheduleKey()
      );

    const scheduledAt = Number(
      oddsSnapshotSchedule?.[
        requestedSport
      ] || 0
    );

    const liveWakeAt =
      Date.now() + 2 * 60 * 1000;

    const shouldWakeOddsSnapshot =
      !Number.isFinite(scheduledAt) ||
      scheduledAt <= 0 ||
      scheduledAt > liveWakeAt;

    console.log(
      'ODDS SNAPSHOT LIVE WAKE CHECK:',
      {
        sport: requestedSport,
        scheduledAt:
          scheduledAt || null,
        liveWakeAt,
        shouldWakeOddsSnapshot
      }
    );

	if (shouldWakeOddsSnapshot){
      await wakeOddsSnapshotSport(
        requestedSport,
        liveWakeAt
      );
    }
  }

  const liveObservationRows = liveGames.map(
    game => ({
      game_key: game.gameKey,
      espn_game_id: game.id,
      away_team: game.awayTeam,
      home_team: game.homeTeam,
      sport: requestedSport,
      seen_live_at: observedAt,
      completed_observed_at: null,
      last_status: 'live',
      updated_at: observedAt
    })
  );

  const completedGames = games.filter(
    isCompletedGame
  );

const possibleFinalGames = games.filter(game => {
  const state = String(
    game.statusState || ''
  ).toLowerCase();

  const name = String(
    game.statusName || ''
  ).toUpperCase();

  const description = String(
    game.statusDescription || ''
  ).toLowerCase();

  return (
    state === 'post' ||
    name.includes('FINAL') ||
    description.includes('final') ||
    game.completed === true
  );
});

if (possibleFinalGames.length > 0) {
  console.log('OBSERVER FINAL CHECK:', {
    sport: requestedSport,
    dates,
    possibleFinalGames: possibleFinalGames.map(game => ({
      gameKey: game.gameKey,
      name: game.name,
      statusName: game.statusName,
      statusState: game.statusState,
      statusDescription: game.statusDescription,
      completed: game.completed,
      acceptedAsCompleted:
        completedGames.some(
          completedGame =>
            completedGame.gameKey === game.gameKey
        )
    }))
  });
}

  if (liveObservationRows.length > 0) {
  await Promise.all(
    liveObservationRows.map(row =>
      redis.set(
        getGameObservationKey(row.game_key),
        {
          seen_live_at: row.seen_live_at,
          completed_observed_at: null,
          last_status: 'live'
        },
        {
          nx: true,
          ex: 12 * 60 * 60
        }
      )
    )
  );
}

    let existingObservations = [];

  if (gameKeys.length > 0) {
    const redisKeys =
      gameKeys.map(gameKey =>
        getGameObservationKey(gameKey)
      );

    const redisObservations =
      await redis.mget(...redisKeys);

    existingObservations =
      gameKeys.flatMap((gameKey, index) => {
        const observation =
          redisObservations[index];

        if (!observation) {
          return [];
        }

        return [{
          game_key: gameKey,
          seen_live_at:
            observation.seen_live_at || null,
          completed_observed_at:
            observation.completed_observed_at || null,
          last_status:
            observation.last_status || null
        }];
      });
  }

  const observationMap = new Map(
    existingObservations.map(observation => [
      observation.game_key,
      observation
    ])
  );

  const gamesNeedingCompletion =
    completedGames.filter(game => {
      const observation =
        observationMap.get(game.gameKey);

      if (
        !observation?.seen_live_at ||
        observation.completed_observed_at
      ) {
        return false;
      }

      const seenLiveAt =
        new Date(observation.seen_live_at).getTime();

      const hoursSinceSeenLive =
        (Date.now() - seenLiveAt) /
        (60 * 60 * 1000);

      return (
        Number.isFinite(hoursSinceSeenLive) &&
        hoursSinceSeenLive <= 8
      );
    });

    for (const game of gamesNeedingCompletion) {
      const completedAt =
        new Date().toISOString();

      const redisKey =
        getGameObservationKey(game.gameKey);

      const redisObservation =
        await redis.get(redisKey);

      if (!redisObservation) {
        continue;
      }

      const completedObservation = {
        ...redisObservation,
        completed_observed_at: completedAt,
        last_status: 'final'
      };

      await redis.set(
        redisKey,
        completedObservation,
        {
          ex: 12 * 60 * 60
        }
      );

      observationMap.set(
        game.gameKey,
        {
          game_key: game.gameKey,
          ...completedObservation
        }
      );
    }

await upsertCompletedGames(
  completedGames,
  requestedSport,
  observationMap
);

  return {
    sport: requestedSport,
    gameCount: games.length,
    liveGameCount:
      liveObservationRows.length,
    completedGameCount:
      completedGames.length,
    newlyCompletedGameCount:
      gamesNeedingCompletion.length,
    observationCount:
      existingObservations.length,
    games,
    existingObservations
  };
}

function getGameStatusPollingInterval(result) {
  const games =
    Array.isArray(result?.games)
      ? result.games
      : [];

  const now = Date.now();

  const hasLiveGame =
    games.some(game =>
      String(game.statusState || '')
        .toLowerCase() === 'in'
    );

  if (hasLiveGame) {
    return GAME_STATUS_POLLING.live;
  }

  const hasUnconfirmedFinal =
    games.some(game => {
      const state = String(
        game.statusState || ''
      ).toLowerCase();

      const name = String(
        game.statusName || ''
      ).toUpperCase();

      const description = String(
        game.statusDescription || ''
      ).toLowerCase();

      const looksFinal =
        state === 'post' ||
        name.includes('FINAL') ||
        name.includes('FULL_TIME') ||
        description.includes('final') ||
        description.includes('full time');

      return (
        looksFinal &&
        game.completed !== true
      );
    });

  if (hasUnconfirmedFinal) {
    return GAME_STATUS_POLLING.live;
  }

  const recentlyStartedPregame =
    games.some(game => {
      const state = String(
        game.statusState || ''
      ).toLowerCase();

      const startTime =
        new Date(game.date).getTime();

      return (
        state === 'pre' &&
        Number.isFinite(startTime) &&
        startTime <= now &&
        startTime > now - 60 * 60 * 1000
      );
    });

  if (recentlyStartedPregame) {
    return GAME_STATUS_POLLING.nearGame;
  }

  const futureStarts = games
    .map(game => new Date(game.date).getTime())
    .filter(startTime =>
      Number.isFinite(startTime) &&
      startTime > now
    );

  if (futureStarts.length === 0) {
    return GAME_STATUS_POLLING.idle;
  }

  const nextStart =
    Math.min(...futureStarts);

  const minutesUntilStart =
    (nextStart - now) / (60 * 1000);

  if (minutesUntilStart <= 60) {
    return GAME_STATUS_POLLING.nearGame;
  }

  if (minutesUntilStart <= 24 * 60) {
    return GAME_STATUS_POLLING.gameDay;
  }

  return GAME_STATUS_POLLING.idle;
}

module.exports = async (req, res) => {
  try {
    const cronSecret = process.env.CRON_SECRET;

    if (
      cronSecret &&
      req.headers.authorization !== `Bearer ${cronSecret}`
    ) {
      return res.status(401).json({
        ok: false,
        error: 'Unauthorized'
      });
    }
	
    const hasExplicitSport =
      Boolean(
        String(req.query.sport || '').trim()
      );	
	
    const requestedSports =
      getRequestedSports(req);

    if (!requestedSports) {
      return res.status(400).json({
        ok: false,
        error: 'Unsupported sport'
      });
    }

    function formatPacificDate(dateValue) {
    const parts = new Intl.DateTimeFormat(
      'en-US',
    {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }
  ).formatToParts(dateValue);

  const values = Object.fromEntries(
    parts.map(part => [
      part.type,
      part.value
    ])
  );

  return (
    `${values.year}` +
    `${values.month}` +
    `${values.day}`
  );
}

const now = new Date();

const yesterday = new Date(
  now.getTime() - 24 * 60 * 60 * 1000
);

const tomorrow = new Date(
  now.getTime() + 24 * 60 * 60 * 1000
);

const dates = [
  formatPacificDate(now),
  formatPacificDate(yesterday),
  formatPacificDate(tomorrow)
];

const gameStatusSchedule =
  hasExplicitSport
    ? {}
    : await getGameStatusSchedule();

const sportsToProcess =
  hasExplicitSport
    ? requestedSports
    : getDueGameStatusSports(
        requestedSports,
        gameStatusSchedule
      );

    const results = [];

    for (const requestedSport of sportsToProcess) {
      const result = await processSport(
        requestedSport,
        dates
      );

      results.push(result);

      if (!hasExplicitSport) {
        const pollingInterval =
          getGameStatusPollingInterval(result);

        gameStatusSchedule[requestedSport] =
          Date.now() + pollingInterval;
      }
    }

    if (!hasExplicitSport) {
      await setGameStatusSchedule(
        gameStatusSchedule
      );
    }

    if (hasExplicitSport && results.length === 1) {
      return res.status(200).json({
        ok: true,
        ...results[0]
      });
    }

    return res.status(200).json({
      ok: true,
      sportCount: results.length,
      totals: {
        gameCount: results.reduce(
          (total, result) =>
            total + result.gameCount,
          0
        ),
        liveGameCount: results.reduce(
          (total, result) =>
            total + result.liveGameCount,
          0
        ),
        completedGameCount: results.reduce(
          (total, result) =>
            total + result.completedGameCount,
          0
        ),
        newlyCompletedGameCount:
          results.reduce(
            (total, result) =>
              total +
              result.newlyCompletedGameCount,
            0
          )
      },
      results
    });
  } catch (err) {
    console.error(
      'Game status observer error:',
      err
    );

    return res.status(500).json({
      ok: false,
      error: err.message
    });
  }
};
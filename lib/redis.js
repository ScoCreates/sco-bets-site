import { Redis } from '@upstash/redis';

const redis = Redis.fromEnv();

export function getOddsSnapshotKey(sport) {
  return `odds_snapshot:${sport}`;
}

export function getCurrentEspnStatusKey(sport) {
  return `current_espn_status:${sport}`;
}

export function getOddsSnapshotScheduleKey() {
  return 'odds_snapshot_schedule';
}

export function getMlbSeriesScheduleKey() {
  return 'mlb_series_schedule';
}

export function getCompletedGamesCacheKey(sport) {
  return `completed_games_cache:${sport}`;
}

export function getCompletedGamesCacheVersionKey(sport) {
  return `completed_games_cache_version:${sport}`;
}

export function getCompletedGamesPendingInvalidationKey(sport) {
  return `completed_games_pending_invalidation:${sport}`;
}

export default redis;
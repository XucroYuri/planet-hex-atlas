const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// The map normally asks for one year. The complete panel is loaded on entry to a longitudinal tool.
export function createObservationStore(readAsset, firstYear, lastYear) {
  let history = null;
  let pendingHistory = null;
  // Keep pending and loaded years in demand order. A late response fills its existing slot.
  const annual = new Map();
  let loadedCount = 0;
  let mostRecentYear;
  function touch(year, entry) {
    // Rendering a map lens reads many regions of the same year in succession.
    if (year !== mostRecentYear) annual.delete(year);
    annual.set(year, entry);
    mostRecentYear = year;
  }
  function retain(entry, rows) {
    entry.rows = rows;
    if (++loadedCount <= 8) return;
    for (const [oldest, candidate] of annual) {
      // The displayed year must survive the look-ahead read that it started.
      if (candidate.rows && oldest !== mostRecentYear) {
        annual.delete(oldest);
        loadedCount--;
        break;
      }
    }
  }
  return {
    value(region, indicator, year) {
      if (history) return history[region]?.[indicator]?.[year - firstYear] ?? null;
      const entry = annual.get(year);
      if (!entry?.rows) return null;
      if (year !== mostRecentYear) touch(year, entry);
      return entry.rows[region]?.[indicator] ?? null;
    },
    ready(year) { return Boolean(history || annual.get(year)?.rows); },
    async ensureYear(year) {
      if (!Number.isInteger(year) || year < firstYear || year > lastYear) throw Error('Invalid observation year');
      if (history) return;
      const existing = annual.get(year);
      if (existing) {
        touch(year, existing);
        return existing.request;
      }
      const entry = {};
      const fromHistory = new Promise(resolve => { entry.useHistory = resolve; });
      const fetched = readAsset(`annual/${year}.json`, false, 3, AbortSignal.timeout(12_000)).then((data) => {
        if (history) return;
        if (data?.year !== year || !isRecord(data.regions) || !Object.values(data.regions).every(isRecord)) {
          throw Error('Invalid annual observations');
        }
        retain(entry, data.regions);
      }).catch(error => {
        annual.delete(year);
        throw error;
      });
      entry.request = Promise.race([fetched, fromHistory]);
      // A read ahead stays a read ahead until the map displays the year.
      annual.set(year, entry);
      return entry.request;
    },
    async ensureHistory() {
      if (history) return;
      if (!pendingHistory) pendingHistory = readAsset('observations.json').then((data) => {
        const length = lastYear - firstYear + 1;
        const completeSeries = series => Array.isArray(series) && series.length === length;
        const completeRegion = metrics => isRecord(metrics) && Object.values(metrics).every(completeSeries);
        if (!Array.isArray(data?.WLD?.pop) || !Object.values(data).every(completeRegion)) {
          throw Error('Invalid observation panel');
        }
        history = data;
        for (const entry of annual.values()) entry.useHistory();
        annual.clear();
        loadedCount = 0;
      }).finally(() => { pendingHistory = null; });
      return pendingHistory;
    },
  };
}

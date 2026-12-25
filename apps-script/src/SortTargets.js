/**
 * SortTargets.js — "Sort targets: most recent first" in the menu.
 *
 * Finished targets (followed, skipped, problem) go to the top, newest first by
 * updated_at, which is when the result was saved. Everyone still waiting or
 * being worked on stays below in the order they already had, because the
 * extension hands out targets from the top down: sorting must not change who
 * is next.
 */

/** Returns the number of finished targets, now at the top. */
function sortTargetsByRecent_() {
  return withLock_(() => {
    const table = new Table(SHEETS.TARGETS);
    const rows = table.rows();
    const finished = rows.filter((t) => FINAL_TARGET_STATUSES.indexOf(t.status) !== -1);
    if (!finished.length) return 0;
    const time = (t) => parseTime_(t.updated_at) || 0;
    const rest = rows.filter((t) => FINAL_TARGET_STATUSES.indexOf(t.status) === -1);
    const order = finished.slice().sort((a, b) => time(b) - time(a) || a._row - b._row).concat(rest);
    if (order.every((t, i) => t._row === i + 2)) return finished.length; // already sorted

    // Sheets' own sort moves whole rows, so colours, notes and extra columns
    // travel with their target. It sorts on a temporary column of positions.
    const sheet = table.sheet;
    const keyCol = table.width + 1;
    if (sheet.getMaxColumns() < keyCol) sheet.insertColumnAfter(table.width);
    const keys = sheet.getRange(2, keyCol, rows.length, 1);
    const position = [];
    order.forEach((t, i) => { position[t._row - 2] = [i + 1]; });
    try {
      keys.setNumberFormat('0').setValues(position);
      sheet.getRange(2, 1, rows.length, keyCol).sort(keyCol);
      SpreadsheetApp.flush();
      if (!keys.getValues().every((v, i) => Number(v[0]) === i + 1)) {
        throw new ApiError('SORT_BLOCKED', 'Some rows could not be sorted. If the Targets tab has a filter on, remove it (Data > Remove filter) and try again. Nothing was lost.');
      }
    } finally {
      keys.clearContent();
    }
    return finished.length;
  });
}

function menuSortTargets() {
  const ui = SpreadsheetApp.getUi();
  try {
    const n = sortTargetsByRecent_();
    ui.alert(n
      ? `${n} finished target(s) are now at the top, most recent first. Everyone still waiting is below, in the same order as before.`
      : 'No one has been followed, skipped or marked as a problem yet, so there is nothing to sort.');
  } catch (err) {
    ui.alert(err.message);
  }
}

/** @param {number} parameter */
export function sourcePredicate(parameter) {
  const source = '$' + parameter + '::text'
  const seed = '$' + (parameter + 1) + '::uuid[]'
  return (
    '(' +
    source +
    ' IS NULL OR CASE WHEN a.id=ANY(' +
    seed +
    ") THEN 'preloaded' WHEN a.burst_id IS NOT NULL THEN 'simulator' ELSE 'mine' END=" +
    source +
    ')'
  )
}
/** @param {string|undefined} scope */
export function sourceValues(scope) {
  if (!scope) return [null, null]
  const [kind, ...ids] = scope.split(',')
  return [kind, ids]
}

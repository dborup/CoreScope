/* === CoreScope — geo-distance.js (#1303 M4) ===
 *
 * The one great-circle distance of the frontend. hop-resolver.js,
 * route-render.js and route-view.js each carried their own copy; they and
 * My Mesh ("Who hears me", the map panel) now call this one.
 *
 *   haversineKm(lat1, lon1, lat2, lon2) -> km (unrounded), or null when a
 *     coordinate is not a finite number (cast at the boundary: strings from
 *     an API are numbers here, null / '' / NaN are not);
 *   formatKm(km) -> "850 m", "4.2 km", "37 km", or '' for no distance.
 *
 * Pure, no DOM: test-issue-1303-reach.js runs it in Node.
 */
'use strict';

(function (root) {
  var R_KM = 6371;
  var RAD = Math.PI / 180;

  function num(v) {
    if (v === null || v === undefined || v === '' || typeof v === 'boolean') return NaN;
    return Number(v);
  }

  function haversineKm(lat1, lon1, lat2, lon2) {
    var a1 = num(lat1), o1 = num(lon1), a2 = num(lat2), o2 = num(lon2);
    if (!(isFinite(a1) && isFinite(o1) && isFinite(a2) && isFinite(o2))) return null;
    var dLat = (a2 - a1) * RAD, dLon = (o2 - o1) * RAD;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a1 * RAD) * Math.cos(a2 * RAD) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R_KM * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
  }

  // Under 1 km in metres (to 10 m), under 10 km to one decimal, else whole
  // kilometres. The unit is always spelled out.
  function formatKm(km) {
    var k = num(km);
    if (!isFinite(k) || k < 0) return '';
    var m = Math.round(k * 100) * 10;
    if (m < 1000) return m + ' m';
    if (k < 10) {
      var d = Math.round(k * 10) / 10;
      return (d < 10 ? d.toFixed(1) : String(d)) + ' km';
    }
    return Math.round(k) + ' km';
  }

  root.GeoDistance = { haversineKm: haversineKm, formatKm: formatKm };
})(typeof window !== 'undefined' ? window : this);

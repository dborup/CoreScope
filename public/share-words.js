/* Words for the two shares Analytics shows per kind of packet (#1968): the
 * share of packets and the share of relay airtime. One place, so Overview,
 * the Airtime tab, legends, table headings and screen-reader text agree. */
(function (root) {
  'use strict';
  var OF_PACKETS = 'of packets';
  var OF_AIRTIME = 'of airtime';
  var W = {
    OF_PACKETS: OF_PACKETS,
    OF_AIRTIME: OF_AIRTIME,
    // "15.9% of airtime" — the figure with what it is a share of.
    packets: function (pctText) { return pctText + ' ' + OF_PACKETS; },
    airtime: function (pctText) { return pctText + ' ' + OF_AIRTIME; },
    headPackets: 'Share ' + OF_PACKETS,
    headAirtime: 'Share ' + OF_AIRTIME,
    // Under the Payload Type Mix bars, which count packets only.
    MIX_NOTE: 'Bars count packets. A long packet that many repeaters pass on uses more airtime than its count shows.',
    AIRTIME_LINK_TEXT: 'See the Airtime tab'
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = W;
  root.ShareWords = W;
})(typeof window !== 'undefined' ? window : this);

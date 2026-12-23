/* === CoreScope — tools/gateway-proto/datagram.js === */
'use strict';

// The payloads a remote-admin client exchanges with a repeater: what goes
// inside the encryption, and the sealed payload around it. The one
// implementation lives in public/mesh-remote.js, which the browser uses;
// see it for the firmware sources it follows.

const mr = require('../../public/mesh-remote.js');

module.exports = {
  REQ_TYPE_GET_STATUS: mr.REQ_TYPE_GET_STATUS, REQ_TYPE_GET_TELEMETRY_DATA: mr.REQ_TYPE_GET_TELEMETRY_DATA,
  ANON_REQ_TYPE: mr.ANON_REQ_TYPE, TXT_TYPE_CLI_DATA: mr.TXT_TYPE_CLI_DATA,
  MAX_LOGIN_PASSWORD: mr.MAX_LOGIN_PASSWORD, ROLE_NAMES: mr.ROLE_NAMES,
  loginPlaintext: mr.loginPlaintext, anonRequestPlaintext: mr.anonRequestPlaintext, cliPlaintext: mr.cliPlaintext,
  requestPlaintext: mr.requestPlaintext, pathPlaintext: mr.pathPlaintext,
  sealAnonReq: mr.sealAnonReq, sealDatagram: mr.sealDatagram, openDatagram: mr.openDatagram,
  parseLoginResponse: mr.parseLoginResponse, parseClockResponse: mr.parseClockResponse,
  parseCliReply: mr.parseCliReply, parseStatus: mr.parseStatus, parsePathReturn: mr.parsePathReturn,
  newIdentityFor: mr.newIdentityFor,
};

/* === CoreScope — tools/gateway-proto/prompt.js === */
'use strict';

// Reads a line from the keyboard without showing it: nothing is echoed, not
// even its length. Resolves with the bytes as a Uint8Array, so the caller
// can zero them after use. Only a terminal is read from, never a pipe or a
// file, so a password cannot come from a script or a saved file.
//
// Keys: Enter ends the line, Backspace removes the last character (all of
// its UTF-8 bytes), Ctrl-U clears the line, Ctrl-C (or Ctrl-D on an empty
// line) cancels. Arrow keys and other escape sequences are ignored.
function readHidden(question, input, output) {
  return new Promise(function (resolve, reject) {
    if (!input.isTTY || typeof input.setRawMode !== 'function') {
      reject(new Error('the password is read from a terminal only'));
      return;
    }
    const bytes = [];
    const clear = function () { bytes.fill(0); bytes.length = 0; };
    let onData = null;
    const done = function (err) {
      input.removeListener('data', onData);
      input.setRawMode(false);
      input.pause();
      output.write('\n');
      if (err) {
        clear();
        reject(err);
      } else {
        const out = Uint8Array.from(bytes);
        clear();
        resolve(out);
      }
    };
    onData = function (chunk) {
      if (chunk[0] === 0x1B) return;   // an escape sequence (arrow keys and the like)
      for (let i = 0; i < chunk.length; i++) {
        const b = chunk[i];
        if (b === 0x0D || b === 0x0A) return done(null);
        if (b === 0x03) return done(new Error('cancelled'));
        if (b === 0x04 && bytes.length === 0) return done(new Error('cancelled'));
        if (b === 0x7F || b === 0x08) {
          let last;
          do { last = bytes.pop(); } while (last !== undefined && (last & 0xC0) === 0x80);
          continue;
        }
        if (b === 0x15) { clear(); continue; }
        if (b >= 0x20) bytes.push(b);
      }
    };
    output.write(question);
    input.setRawMode(true);
    input.resume();
    input.on('data', onData);
  });
}

module.exports = { readHidden };

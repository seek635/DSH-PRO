'use strict';

const { StringDecoder } = require('string_decoder');

// A long task may emit more tool events than the bounded local transcript.
// Parse complete lines as they arrive so a late final event remains readable.
const MAX_EVENT_LENGTH = 1024 * 1024;
const MAX_ANSWER_LENGTH = 32 * 1024;

function readFinalEvent() {
  const decoder = new StringDecoder('utf8');
  let line = '';
  let skipping = false;
  let sessionStarted = false;
  let answer = '';

  function readLine(value) {
    let event;
    try { event = JSON.parse(value); } catch { return; }
    if (event?.type === 'session' && typeof event.sessionId === 'string') sessionStarted = true;
    if (sessionStarted && event?.type === 'final' && typeof event.text === 'string') {
      answer = event.text.trim();
    }
  }

  function consume(text) {
    const fragments = text.split('\n');
    for (let i = 0; i < fragments.length; i++) {
      if (line.length + fragments[i].length > MAX_EVENT_LENGTH) {
        skipping = true;
        line = '';
      }
      if (!skipping) line += fragments[i];
      if (i < fragments.length - 1) {
        if (!skipping) readLine(line);
        line = '';
        skipping = false;
      }
    }
  }

  return {
    push(chunk) { consume(decoder.write(chunk)); },
    finish() {
      consume(decoder.end());
      if (line && !skipping) readLine(line);
      if (answer.length <= MAX_ANSWER_LENGTH) return answer;
      return answer.slice(0, MAX_ANSWER_LENGTH).replace(/[\uD800-\uDBFF]$/, '') + '\n\n…（答复已达到显示上限。）';
    },
  };
}

module.exports = { readFinalEvent };

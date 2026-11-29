// -----------------------------------------------------------------------------
// Buttons of the Configuration screen (manifest `actions`), wired in index.js
// to the manager (src/dyson/manager.js).
//
// The Configuration screen shows a RESOLVED message as a success (green) and a
// THROWN error as a failure (red). So a handler resolves its multi-language
// message only when the operation worked, and calls `fail` for everything
// else: not signed in, a code Dyson refused, a device that does not answer.
// -----------------------------------------------------------------------------

/**
 * An error whose `message` is a multi-language object instead of a string.
 * The SDK relays `message` untouched, and the Configuration screen picks the
 * language of the user in it, exactly as it does for a success message: the
 * red message is translated too. The logs keep the English text.
 */
export class ActionFailure extends Error {
  /** @param {{ en: string, fr: string, de: string, es: string }} text */
  constructor(text) {
    super(text.en);
    this.name = 'ActionFailure';
    this.message = text;
  }

  toString() {
    return `${this.name}: ${this.message.en}`;
  }
}

/**
 * Fail the action: the message is displayed in red under the button, in the
 * language of the user.
 * @param {{ en: string, fr: string, de: string, es: string }} message
 * @returns {never}
 */
export function fail(message) {
  throw new ActionFailure(message);
}

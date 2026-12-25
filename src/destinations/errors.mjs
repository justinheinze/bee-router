/**
 * A delivery that didn't work.
 *   transient: true   the destination is down or busy; nothing is wrong with the item. It waits
 *                     and is tried again, without using up an attempt.
 *   transient: false  the destination refused it. Counts as an attempt.
 */
export class DeliveryError extends Error {
  constructor(message, { transient = false, hint = null } = {}) {
    super(message);
    this.name = "DeliveryError";
    this.transient = transient;
    this.hint = hint;
  }
}

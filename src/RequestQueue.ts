/** Runs tasks strictly one after another, the gateway can't handle parallel requests. */
export class RequestQueue {
  private tail: Promise<unknown> = Promise.resolve();

  add<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    // a failed task must not block the ones behind it
    this.tail = result.catch(() => undefined);
    return result;
  }
}

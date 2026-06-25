export class RuntimeStatusSync {
  constructor({
    runtimeStatus,
    host,
    adapter,
    sessionStore
  }) {
    this.runtimeStatus = runtimeStatus;
    this.host = host;
    this.adapter = adapter;
    this.sessionStore = sessionStore;
  }

  async sync() {
    if (!this.runtimeStatus) {
      return;
    }
    const hostState = this.host.getRuntimeState?.() || { connected: false };
    const adapterState = this.adapter.getRuntimeState?.() || { subscribe: "idle", poll: "disabled" };
    this.runtimeStatus.setHostConnected(hostState.connected);
    this.runtimeStatus.setLoopState("subscribe", adapterState.subscribe);
    this.runtimeStatus.setLoopState("poll", adapterState.poll);
    await this.runtimeStatus.writeSnapshot({
      sessionStore: this.sessionStore
    });
  }
}

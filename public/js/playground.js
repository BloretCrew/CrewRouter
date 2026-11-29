class PlaygroundApp {
  constructor() {
    this.messages = [];
    this.models = [];
    this.streaming = false;
    this.abortController = null;
    this.totalCost = 0;
    this.totalTokens = 0;
    this.conversations = [];
    this.activeConvId = null;
    this.contextMenuTarget = null;
    this.replyTo = null;
    this.thinkingCapabilities = {};
    this.init();
  }
}

let pgApp;
document.addEventListener('DOMContentLoaded', () => {
  pgApp = new PlaygroundApp();
});

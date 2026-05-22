const { onRequest } = require("firebase-functions/v2/https");
const { handleBridgeRequest } = require("./bridge");

exports.bridgeAgoraToDembrane = onRequest(
  {
    region: "europe-west1",
    timeoutSeconds: 540,
    memory: "1GiB",
    concurrency: 1,
    invoker: "public",
  },
  handleBridgeRequest
);

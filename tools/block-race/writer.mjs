// One isolated writer per client. Only the parent can access the fixture.
import { once } from "node:events";
import { parentPort, workerData } from "node:worker_threads";
import { editBlock } from "../../packages/workbench/src/block-write.js";

const { expected, coordinated, operationKey, patch } = workerData;
async function request(values) {
  parentPort.postMessage({ values });
  const [answer] = await once(parentPort, "message");
  return answer;
}
const result = await editBlock({ coordinated, read: () => request(), write: request }, {
  expectedRevision: expected.revision, expected, operationKey, patch,
});
parentPort.postMessage({ status: result.conflict ? "conflict" : result.duplicate ? "duplicate" : "committed" });

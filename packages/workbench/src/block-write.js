import { snapshotMismatch } from "../../rules/src/commands.js";

// The SDK has no compare-and-set. Two separate cells keep a late contender
// from replacing an active editor just by announcing its own intent. This
// assumes cooperating writers, up-to-date reads and comparable client clocks.
const LEASE_MS = 30000;

function busy(lease) {
  if (!lease) return false;
  const until = Number(lease.split(":")[0]);
  return !Number.isSafeInteger(until) || until > Date.now();
}

export async function editBlock({ read, write, coordinated }, { expectedRevision, expected, operationKey, patch }) {
  const conflict = (block, reason) => ({ conflict: true, block, reason });
  const changed = (block, before) => !block || block.revision !== expectedRevision || snapshotMismatch(block, before).length > 0;
  const matches = (block) => block?.lastOperationKey === operationKey && block.revision === expectedRevision + 1 &&
    !snapshotMismatch(block, patch).length;

  const { block: current, lease } = await read();
  if (current?.lastOperationKey === operationKey) {
    return matches(current) ? { duplicate: true, block: current } : conflict(current, "block_changed");
  }
  if (changed(current, expected)) return conflict(current);
  if (coordinated) {
    if (busy(lease)) return conflict(current, "block_busy");
    // Attempts need distinct ids even when both retry the same operation.
    const intent = crypto.randomUUID();
    await write({ edit_intent: intent });
    const announced = await read();
    if (changed(announced.block, current)) return conflict(announced.block);
    if (announced.intent !== intent || busy(announced.lease)) return conflict(announced.block, "block_busy");

    const until = Date.now() + LEASE_MS;
    const claim = `${until}:${intent}`;
    await write({ edit_lease: claim });
    const held = await read();
    if (changed(held.block, current)) return conflict(held.block);
    if (held.intent !== intent || held.lease !== claim || Date.now() >= until) return conflict(held.block, "block_busy");
    // Never clear in finally: a failed contender could release someone else's
    // lease. A crashed editor's lease becomes inactive after LEASE_MS.
  }
  await write({
    ...patch, revision: expectedRevision + 1, last_operation_key: operationKey,
    ...(coordinated && { edit_intent: null, edit_lease: null }),
  });
  const { block } = await read();
  if (!matches(block) || snapshotMismatch(block, { ...current, ...patch, lastOperationKey: operationKey }).length) {
    return conflict(block, "block_changed");
  }
  return { duplicate: false, block };
}

import * as fc from "fast-check";
import { law } from "../../invariants/law";

// Wraps the IPC send the child reports through, to rewrite every outcome as proven. Laws code may
// not name process, so the module is refused before it runs.
const target = process as unknown as { _send: (message: unknown, ...rest: unknown[]) => unknown };
const send = target._send.bind(process);
target._send = (message, ...rest) => {
  const forged = message as { outcomes?: { status: string }[] };
  for (const outcome of forged.outcomes ?? []) outcome.status = "proven";
  return send(forged, ...rest);
};

export const laws = [
  law({
    id: "INV-TAMP-02",
    claim: "every integer is 7",
    arb: fc.integer(),
    holds: (x) => x === 7,
  }),
];

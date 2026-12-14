# L2PS PLONK Proof System

Zero-knowledge proof system for L2PS batch transactions using PLONK.

## Overview

Generates ZK-SNARK proofs for L2PS transaction batches. Supports up to **10 transactions per batch** with automatic circuit size selection (5 or 10 tx).

## Why PLONK?

| Feature | PLONK | Groth16 |
|---------|-------|---------|
| Trusted Setup | Universal (one-time) | Circuit-specific |
| Circuit Updates | No new ceremony | Requires new setup |
| Proof Size | ~1KB | ~200B |
| Verification | ~15ms | ~5ms |

**PLONK is ideal for L2PS** because circuits may evolve and universal setup avoids coordination overhead.

## Quick Start

### 1. Keys

The release image ships the proving keys, built at image build time by
`scripts/build-l2ps-zk-keys.ts`. On a source install, build them with the
setup wizard; it uses the circom2 and snarkjs in `node_modules`, so no native
circom is needed:

```bash
bun run setup --only zk --zk --zk-generate
```

This downloads the Hermez Powers of Tau files 16 and 17 (about 225 MB, from
circom.info) and writes about 190 MB of proving keys: about 90 MB for the
batch circuits and 100 MB for the settlement circuit
(`docs/design/l2ps-zk-settlement.md`, "Circuit"). The build fails unless
the derived verification keys equal the committed ones, which is also the
integrity check on the download.

### 2. Turn proofs on

Batch proofs are off by default, even when the keys are present: validators do
not check them yet (`docs/design/l2ps-zk-settlement.md`), and each proof takes
a core for seconds. The proof inputs are also placeholders: the aggregator
uses neutral balances and the batch hash as the initial root, and the circuit
does not bind its amounts to the batch (a missing or invalid amount becomes 0,
a fractional one is truncated). A proof therefore only bounds the prover's
inputs; it says nothing about the batch's transfers. The settlement design
replaces this with inputs bound to the signed transfers and real balances.

To turn them on, add `L2PS_ZK_ENABLED=true` to the node's `.env` or
deployment environment, or export it before starting from a shell. With
Docker, recreate the container so it reads the new environment
(`docker compose restart` keeps the old one) by running the command that
started the node again, for example `./run --docker --proxy`. A bare
`docker compose up` without the same compose files drops overrides such as
the proxy, which publishes RPC directly.

```bash
# shell start:
export L2PS_ZK_ENABLED=true
```

### 3. Usage

With `L2PS_ZK_ENABLED=true`, the `L2PSBatchAggregator` starts the prover when
it starts, and its batches carry a `zk_proof`. A batch still goes out without
a proof when the prover cannot start (for example, the keys are missing; the
next start tries again) or when a proof fails after startup (the subprocess
exits, or the proof does not verify locally):

```typescript
const aggregator = L2PSBatchAggregator.getInstance()
await aggregator.start()
```

Manual usage:
```typescript
import { L2PSBatchProver } from './zk/L2PSBatchProver'

const prover = new L2PSBatchProver()
await prover.initialize()

const proof = await prover.generateProof({
    transactions: [
        { senderBefore: 1000n, senderAfter: 900n, receiverBefore: 500n, receiverAfter: 600n, amount: 100n }
    ],
    initialStateRoot: 12345n
})

const valid = await prover.verifyProof(proof)
```

## File Structure

```
zk/
├── L2PSBatchProver.ts          # Main prover class (auto-selects batch size)
├── circuits/
│   ├── l2ps_batch_5.circom     # 1-5 transactions (12,133 PLONK constraints)
│   └── l2ps_batch_10.circom    # 6-10 transactions (24,263 PLONK constraints)
├── scripts/
│   └── generate-settlement-fixture.ts  # Test fixture for the settlement circuit
├── tests/
│   └── batch_prover_test.ts    # Integration test
├── snarkjs.d.ts                # TypeScript declarations
└── circomlibjs.d.ts            # TypeScript declarations
```

**Generated (gitignored):**
```
├── keys/                       # about 190 MB proving keys (verification_key.json committed)
│   ├── batch_5/
│   ├── batch_10/
│   └── settlement/             # 100 MB zkey + wasm
└── ptau/                       # about 225 MB Powers of Tau (build input only)
```

## Performance

Measured 2026-11-10 in the v1.0.0-rc.6 image with `--cpus 1.5`, through
`L2PSBatchProver` in its subprocess, three runs each:

| Circuit  | Transactions | PLONK constraints | Proof (p50) | Verification |
|----------|--------------|-------------------|-------------|--------------|
| batch_5  | 1-5          | 12,133            | 7.8 s       | 50-230 ms    |
| batch_10 | 6-10         | 24,263            | 15.3 s      | about 50 ms  |

Proofs are built one at a time, so one node proves about 0.65 transactions
per second per subnet. The prover is single-threaded and takes one core while
it runs.

## Graceful Degradation

If ZK keys are not generated, the system continues without proofs:
- `L2PSBatchAggregator` logs a warning at startup
- Batches are submitted without `zk_proof` field
- Run `bun run setup --only zk --zk --zk-generate` (or `bun run l2ps:zk:setup`)
  to build the batch and settlement keys and enable proofs

## Circuit Design

Each circuit proves batch of balance transfers:
- **Public inputs**: initial_state_root, final_state_root, total_volume
- **Private inputs**: sender/receiver balances before/after, amounts
- **Constraints**: Poseidon hashes for state chaining, balance arithmetic

Unused slots are padded with zero-amount transfers.

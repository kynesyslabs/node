# Genesis validator seats: steps for the NFT holder

About 15 minutes, on your own machine. The wallet key never leaves it.

Each genesis validator seat is backed by one Node NFT. A small script creates a
fresh validator identity per NFT and sends one Solana transaction per seat from
the wallet that holds it. The memo of that transaction names the validator.
The NFTs stay in your wallet, and they must stay there for as long as the seats
exist: if one leaves the wallet, any node can challenge that seat.

## You need

- The Solana wallet holding the Node NFTs. They must be on the current allowlist
  of 500 licences (`src/features/staking/nft-allowlist.json`; voided duplicates are not
  on it). Keep about 0.05 SOL in it for fees; each seat costs one ordinary
  transaction fee.
- `git` and Bun 1.4.4 (`curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.4"`).
- The list of node URLs, one per seat. It is sent to you with this guide.

## Steps

1. Get the code:

   ```bash
   git clone https://github.com/kynesyslabs/node.git && cd node
   git checkout stabilisation
   bun install
   ```

2. Export the wallet's private key. In Phantom, open Settings, then Manage
   Accounts, pick the account, then Show Private Key. Save the key on one line
   in a file outside the repo, for example `~/seat-key.txt`. A
   `solana-keygen` JSON file or a 12/24-word recovery phrase works too.

3. Run:

   ```bash
   bun scripts/genesis-seeds.ts --key ~/seat-key.txt > ~/seeds.json
   ```

   - It lists the allowlisted NFTs the wallet holds. Type the numbers of the
     NFTs to use, for example `1 2 3 4 5 6 7 8 9 10`.
   - For each NFT it asks for the node URL. Paste the URLs from the list, one
     per prompt, in order.
   - It then sends one proof per seat and checks them. It ends with
     "stdout holds the seed nodes' signing mnemonics".

4. Delete the key file: `rm ~/seat-key.txt`.

5. Split the result:

   ```bash
   jq '{validators}' ~/seeds.json > ~/seats-public.json
   jq '.mnemonics' ~/seeds.json > ~/seats-mnemonics.json
   ```

   - `seats-public.json` holds no secrets: addresses, URLs, NFT mints and proof
     transactions. Send it to the genesis builder.
   - `seats-mnemonics.json` holds each validator's signing key. Hand it to the
     people who deploy the nodes the same way the treasury keys were handled,
     never through Slack, DMs or email. Then delete `~/seeds.json`.

## If something fails

- "holds no allowlisted node NFT": the wallet or the NFTs are not the ones on
  the allowlist.
- A failure part way: the seats already proven are printed. Send that output
  as it is; nothing has to be repeated for them.
